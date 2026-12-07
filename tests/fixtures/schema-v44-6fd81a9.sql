-- A Soldeck database as a real older version left it: built by commit 6fd81a9 (UX round 4,
-- schema version 44) with its own migrate(), then one project, application and environment added
-- through that version's own APIs (fake project id, no GCP). Public schema only, from pg_dump
-- --column-inserts with psql-only lines removed. Used by tests/schema-upgrade.test.ts. Do not edit by hand.

CREATE FUNCTION public.prevent_discovery_history_mutation() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
        BEGIN
          RAISE EXCEPTION '% history is immutable', TG_TABLE_NAME;
        END;
        $$;
CREATE FUNCTION public.record_drift_deployment_rollout() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
        BEGIN
          IF NEW.status = 'rolling_out' AND NEW.drift_rollout_started_at IS NULL THEN
            NEW.drift_rollout_started_at := clock_timestamp();
          END IF;
          RETURN NEW;
        END;
        $$;
CREATE FUNCTION public.record_drift_operation_execution() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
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
CREATE FUNCTION public.record_drift_structural_apply() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
        BEGIN
          IF NEW.status = 'applying' AND NEW.drift_apply_started_at IS NULL THEN
            NEW.drift_apply_started_at := clock_timestamp();
          END IF;
          RETURN NEW;
        END;
        $$;
CREATE FUNCTION public.record_drift_teardown_resources() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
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
CREATE FUNCTION public.record_ownership_mutation_start() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
        BEGIN
          IF NEW.execution_metadata @> '{"mutationStarted":true}'
            AND NOT COALESCE(OLD.execution_metadata @> '{"mutationStarted":true}', false) THEN
            NEW.execution_metadata := NEW.execution_metadata ||
              jsonb_build_object('driftMutationStartedAt', clock_timestamp());
          END IF;
          RETURN NEW;
        END;
        $$;
CREATE FUNCTION public.reject_audit_log_mutation() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
  BEGIN
    RAISE EXCEPTION 'Audit Log is append-only';
  END;
  $$;
CREATE TABLE public.applications (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL
);
CREATE TABLE public.audit_log (
    organization_id uuid NOT NULL,
    id bigint NOT NULL,
    cloud_target_id uuid,
    actor text NOT NULL,
    action text NOT NULL,
    outcome text NOT NULL,
    details jsonb NOT NULL,
    occurred_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    application_id uuid,
    environment_id uuid
);
ALTER TABLE public.audit_log ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.audit_log_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);
CREATE TABLE public.billing_cost_snapshots (
    organization_id uuid NOT NULL,
    cloud_target_id uuid NOT NULL,
    config_revision uuid,
    connection jsonb,
    budgets jsonb,
    costs jsonb,
    observed_at timestamp with time zone,
    attempted_at timestamp with time zone,
    next_refresh_at timestamp with time zone,
    refresh_token uuid,
    refresh_expires_at timestamp with time zone
);
CREATE TABLE public.billing_export_configs (
    organization_id uuid NOT NULL,
    cloud_target_id uuid NOT NULL,
    billing_project_id text NOT NULL,
    dataset_id text NOT NULL,
    table_name text NOT NULL,
    revision uuid NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    updated_by text NOT NULL,
    CONSTRAINT billing_export_configs_billing_project_id_check CHECK ((billing_project_id ~ '^[a-z][a-z0-9-]{4,28}[a-z0-9]$'::text)),
    CONSTRAINT billing_export_configs_dataset_id_check CHECK (((char_length(dataset_id) <= 1024) AND (dataset_id ~ '^[A-Za-z0-9_]+$'::text))),
    CONSTRAINT billing_export_configs_table_name_check CHECK (((char_length(table_name) <= 1024) AND (table_name ~ '^[A-Za-z0-9_]+$'::text)))
);
CREATE TABLE public.blueprint_launch_resources (
    organization_id uuid NOT NULL,
    launch_id uuid NOT NULL,
    managed_resource_id uuid NOT NULL,
    resource_key text NOT NULL,
    ordinal integer NOT NULL,
    environment_id uuid NOT NULL,
    CONSTRAINT blueprint_launch_resources_ordinal_check CHECK ((ordinal >= 0))
);
CREATE TABLE public.blueprint_launches (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organization_id uuid NOT NULL,
    environment_id uuid NOT NULL,
    blueprint_id text NOT NULL,
    blueprint_version integer NOT NULL,
    request_id uuid NOT NULL,
    params_hash text NOT NULL,
    structural_change_id uuid NOT NULL,
    actor text NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
CREATE TABLE public.bucket_discovery_tombstones (
    project_id text NOT NULL,
    bucket_name text NOT NULL,
    deleted_at timestamp with time zone NOT NULL
);
CREATE TABLE public.cloud_audits (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    cloud_target_id uuid NOT NULL,
    status text NOT NULL,
    items jsonb DEFAULT '[]'::jsonb NOT NULL,
    billable_count integer DEFAULT 0 NOT NULL,
    orphan_count integer DEFAULT 0 NOT NULL,
    error_message text,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    completed_at timestamp with time zone,
    worker_lease_token uuid,
    worker_lease_expires_at timestamp with time zone,
    CONSTRAINT cloud_audits_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'running'::text, 'succeeded'::text, 'failed'::text])))
);
CREATE TABLE public.cloud_targets (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    project_id text NOT NULL,
    display_name text NOT NULL,
    default_region text NOT NULL,
    status text DEFAULT 'unverified'::text NOT NULL,
    diagnostics text[] DEFAULT '{}'::text[] NOT NULL,
    verification_id uuid,
    disconnected_at timestamp with time zone,
    last_discovered_at timestamp with time zone,
    CONSTRAINT cloud_targets_status_check CHECK ((status = ANY (ARRAY['unverified'::text, 'verifying'::text, 'healthy'::text, 'failed'::text])))
);
CREATE TABLE public.database_admin_mutations (
    organization_id uuid NOT NULL,
    id uuid NOT NULL,
    database_id uuid NOT NULL,
    cloud_target_id uuid NOT NULL,
    application_id uuid,
    environment_id uuid,
    project_id text NOT NULL,
    instance_name text NOT NULL,
    region text NOT NULL,
    kind text NOT NULL,
    object_name text NOT NULL,
    user_type text,
    user_host text,
    requested_by text NOT NULL,
    requested_role text NOT NULL,
    confirmed_by text,
    status text NOT NULL,
    stage text NOT NULL,
    worker_lease_token uuid,
    worker_lease_expires_at timestamp with time zone,
    reconcile_after timestamp with time zone,
    submission_started_at timestamp with time zone,
    provider_operation_project text,
    provider_operation_name text,
    staging_secret_id text,
    staging_secret_version text,
    destination_secret_id text,
    destination_secret_version text,
    secret_rollout text DEFAULT 'not_applicable'::text NOT NULL,
    rollout_change_id uuid,
    rollout_applied_at timestamp with time zone,
    cleanup_state text DEFAULT 'not_required'::text NOT NULL,
    recovery_code text,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    completed_at timestamp with time zone,
    reservation_released_at timestamp with time zone,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    cutover_strategy text,
    maintenance_acknowledged boolean DEFAULT false NOT NULL,
    cutover_plan_change_id uuid,
    cutover_plan_digest text,
    cutover_consumers jsonb,
    cutover_approved_by text,
    cutover_approved_at timestamp with time zone,
    cutover_approval_digest text,
    recovery_evidence jsonb,
    failure_reason text,
    CONSTRAINT database_admin_mutations_check CHECK (((provider_operation_project IS NULL) = (provider_operation_name IS NULL))),
    CONSTRAINT database_admin_mutations_cleanup_state_check CHECK ((cleanup_state = ANY (ARRAY['not_required'::text, 'pending'::text, 'complete'::text, 'failed'::text]))),
    CONSTRAINT database_admin_mutations_cutover_strategy_check CHECK (((cutover_strategy IS NULL) OR (cutover_strategy = ANY (ARRAY['managed_maintenance'::text, 'manual_maintenance'::text])))),
    CONSTRAINT database_admin_mutations_destination_secret_version_check CHECK ((destination_secret_version ~ '^[1-9][0-9]*$'::text)),
    CONSTRAINT database_admin_mutations_metadata_check CHECK ((jsonb_typeof(metadata) = 'object'::text)),
    CONSTRAINT database_admin_mutations_secret_rollout_check CHECK ((secret_rollout = ANY (ARRAY['queued'::text, 'awaiting_confirmation'::text, 'manual_required'::text, 'not_applicable'::text]))),
    CONSTRAINT database_admin_mutations_stage_check CHECK ((stage = ANY (ARRAY['reserved'::text, 'validating'::text, 'staging_secret'::text, 'secret_staged'::text, 'preparing_cutover'::text, 'awaiting_cutover_approval'::text, 'cutover_approved'::text, 'submitting'::text, 'polling'::text, 'sql_succeeded'::text, 'publishing_secret'::text, 'secret_published'::text, 'rollout_pending'::text, 'rolling_out'::text, 'awaiting_manual_cutover'::text, 'complete'::text, 'submission_unknown'::text, 'recovery_required'::text]))),
    CONSTRAINT database_admin_mutations_staging_secret_version_check CHECK ((staging_secret_version ~ '^[1-9][0-9]*$'::text)),
    CONSTRAINT database_admin_mutations_status_check CHECK ((status = ANY (ARRAY['running'::text, 'succeeded'::text, 'failed'::text, 'recovery_required'::text])))
);
CREATE TABLE public.database_backups (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    ownership text NOT NULL,
    database_id uuid NOT NULL,
    database_name text NOT NULL,
    cloud_target_id uuid NOT NULL,
    environment_id uuid,
    operation_id uuid,
    external_backup_id text NOT NULL,
    status text NOT NULL,
    size_bytes bigint,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    completed_at timestamp with time zone,
    source_project_id text,
    CONSTRAINT database_backups_ownership_check CHECK ((ownership = ANY (ARRAY['managed'::text, 'external'::text]))),
    CONSTRAINT database_backups_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'succeeded'::text, 'failed'::text])))
);
CREATE TABLE public.deployment_sources (
    organization_id uuid NOT NULL,
    environment_id uuid NOT NULL,
    managed_resource_id uuid NOT NULL,
    config jsonb NOT NULL,
    protected_authorization jsonb,
    last_webhook_delivery jsonb,
    github_installation_id text,
    github_repository_id text,
    branch_poll_tip text,
    branch_poll_after timestamp with time zone,
    branch_poll_claim uuid,
    last_branch_poll jsonb,
    CONSTRAINT deployment_source_github_identity CHECK (((NOT (github_installation_id IS DISTINCT FROM (config ->> 'githubInstallationId'::text))) AND (NOT (github_repository_id IS DISTINCT FROM (config ->> 'githubRepositoryId'::text))))),
    CONSTRAINT deployment_source_github_pair CHECK (((github_installation_id IS NULL) = (github_repository_id IS NULL)))
);
CREATE TABLE public.deployments (
    organization_id uuid NOT NULL,
    environment_id uuid NOT NULL,
    managed_resource_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    source_config jsonb NOT NULL,
    commit_sha text NOT NULL,
    actor text NOT NULL,
    status text NOT NULL,
    revision_name text,
    active boolean DEFAULT false NOT NULL,
    image text,
    webhook_delivery text,
    build_logs text DEFAULT ''::text NOT NULL,
    migration_logs text DEFAULT ''::text NOT NULL,
    rollout_logs text DEFAULT ''::text NOT NULL,
    error_message text,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    completed_at timestamp with time zone,
    migration_submitted_at timestamp with time zone,
    migration_operation_name text,
    rollout_mode text DEFAULT 'automatic'::text NOT NULL,
    promotion_generation integer,
    service_rollout jsonb,
    protected_git_authorized boolean DEFAULT false NOT NULL,
    build_submitted_at timestamp with time zone,
    build_id text,
    rollout_outcome text,
    rollout_reason text,
    migration_correlation_id uuid,
    staged_build_source jsonb,
    branch_poll_id uuid,
    drift_rollout_started_at timestamp with time zone,
    job_rollout jsonb,
    CONSTRAINT deployments_job_rollout_check CHECK (((job_rollout IS NULL) OR (jsonb_typeof(job_rollout) = 'object'::text))),
    CONSTRAINT deployments_rollout_mode_check CHECK ((rollout_mode = ANY (ARRAY['automatic'::text, 'candidate'::text]))),
    CONSTRAINT deployments_rollout_outcome_check CHECK ((rollout_outcome = ANY (ARRAY['staged'::text, 'promoted'::text]))),
    CONSTRAINT deployments_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'building'::text, 'migrating'::text, 'rolling_out'::text, 'succeeded'::text, 'failed'::text, 'rolled_back'::text])))
);
CREATE TABLE public.discovery_comparisons (
    organization_id uuid NOT NULL,
    cloud_target_id uuid NOT NULL,
    discovery_id uuid NOT NULL,
    previous_discovery_id uuid,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    scope_results jsonb NOT NULL,
    changes jsonb NOT NULL,
    CONSTRAINT discovery_comparisons_changes_check CHECK ((jsonb_typeof(changes) = 'array'::text)),
    CONSTRAINT discovery_comparisons_scope_results_check CHECK ((jsonb_typeof(scope_results) = 'array'::text))
);
CREATE TABLE public.discovery_runs (
    organization_id uuid NOT NULL,
    cloud_target_id uuid NOT NULL,
    discovery_id uuid NOT NULL,
    requested_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    inventory jsonb NOT NULL,
    architecture jsonb NOT NULL
);
CREATE TABLE public.discovery_snapshots (
    organization_id uuid NOT NULL,
    cloud_target_id uuid NOT NULL,
    discovery_id uuid NOT NULL,
    project_id text NOT NULL,
    requested_at timestamp with time zone NOT NULL,
    started_at timestamp with time zone,
    completed_at timestamp with time zone NOT NULL,
    inventory_status text NOT NULL,
    normalization_version integer DEFAULT 1 NOT NULL,
    coverage jsonb NOT NULL,
    resources jsonb NOT NULL,
    correlations jsonb NOT NULL,
    CONSTRAINT discovery_snapshots_correlations_check CHECK ((jsonb_typeof(correlations) = 'array'::text)),
    CONSTRAINT discovery_snapshots_coverage_check CHECK ((jsonb_typeof(coverage) = 'array'::text)),
    CONSTRAINT discovery_snapshots_inventory_status_check CHECK ((inventory_status = ANY (ARRAY['succeeded'::text, 'partial'::text, 'failed'::text, 'skipped'::text]))),
    CONSTRAINT discovery_snapshots_resources_check CHECK ((jsonb_typeof(resources) = 'array'::text))
);
CREATE TABLE public.drift_review_items (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    cloud_target_id uuid NOT NULL,
    discovery_id uuid NOT NULL,
    change_key text NOT NULL,
    resource_type text NOT NULL,
    scope text NOT NULL,
    region text NOT NULL,
    native_name text NOT NULL,
    kind text NOT NULL,
    classification text NOT NULL,
    observed_at timestamp with time zone NOT NULL,
    status text DEFAULT 'open'::text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_by text DEFAULT 'system'::text NOT NULL,
    resolution_note text,
    CONSTRAINT drift_review_items_check CHECK (((status <> 'resolved'::text) OR ((resolution_note IS NOT NULL) AND (resolution_note ~ '[^[:space:]]'::text)))),
    CONSTRAINT drift_review_items_classification_check CHECK ((classification = ANY (ARRAY['out_of_band'::text, 'soldeck_change_possible'::text]))),
    CONSTRAINT drift_review_items_kind_check CHECK ((kind = ANY (ARRAY['added'::text, 'removed'::text, 'changed'::text]))),
    CONSTRAINT drift_review_items_resource_type_check CHECK ((resource_type = ANY (ARRAY['service'::text, 'job'::text, 'database'::text, 'secret'::text, 'bucket'::text]))),
    CONSTRAINT drift_review_items_status_check CHECK ((status = ANY (ARRAY['open'::text, 'acknowledged'::text, 'investigating'::text, 'resolved'::text]))),
    CONSTRAINT drift_review_items_version_check CHECK ((version > 0))
);
CREATE TABLE public.environment_teardowns (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    environment_id uuid NOT NULL,
    status text NOT NULL,
    destroy_preview text,
    confirmation_token uuid,
    confirmed_at timestamp with time zone,
    post_audit_items jsonb DEFAULT '[]'::jsonb NOT NULL,
    remaining_billable_count integer DEFAULT 0 NOT NULL,
    error_message text,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    completed_at timestamp with time zone,
    drift_resource_identities jsonb,
    audit_resources jsonb,
    worker_lease_token uuid,
    worker_lease_expires_at timestamp with time zone,
    plan_ref uuid,
    plan_digest text,
    confirmed_plan_digest text,
    recovery_reason text,
    CONSTRAINT environment_teardowns_audit_resources_check CHECK (((audit_resources IS NULL) OR (jsonb_typeof(audit_resources) = 'array'::text))),
    CONSTRAINT environment_teardowns_status_check CHECK ((status = ANY (ARRAY['planning'::text, 'awaiting_confirmation'::text, 'destroying'::text, 'auditing'::text, 'destroyed'::text, 'failed'::text, 'recovery_required'::text])))
);
CREATE TABLE public.environments (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    application_id uuid NOT NULL,
    cloud_target_id uuid NOT NULL,
    name text NOT NULL,
    protection_tier text NOT NULL,
    CONSTRAINT environments_protection_tier_check CHECK ((protection_tier = ANY (ARRAY['standard'::text, 'protected'::text])))
);
CREATE TABLE public.external_resources (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    cloud_target_id uuid NOT NULL,
    resource_type text NOT NULL,
    native_name text NOT NULL,
    region text NOT NULL,
    status text DEFAULT 'unknown'::text NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    last_synced_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT external_resources_resource_type_check CHECK ((resource_type = ANY (ARRAY['service'::text, 'job'::text, 'database'::text, 'secret'::text, 'bucket'::text])))
);
CREATE TABLE public.github_app_installations (
    id text NOT NULL,
    organization_id uuid NOT NULL,
    account_id text NOT NULL,
    account_login text NOT NULL,
    connected_by text NOT NULL,
    github_installer text NOT NULL,
    connected_at timestamp with time zone DEFAULT now() NOT NULL,
    branch_poll_after timestamp with time zone
);
CREATE TABLE public.iam_mutation_requests (
    id uuid NOT NULL,
    organization_id uuid NOT NULL,
    cloud_target_id uuid NOT NULL,
    request_id uuid NOT NULL,
    payload_hash text NOT NULL,
    action text NOT NULL,
    status text NOT NULL,
    actor text NOT NULL,
    execution_principal text NOT NULL,
    protected_confirmations jsonb NOT NULL,
    correlation_id uuid NOT NULL,
    result jsonb,
    error_code text,
    error_message text,
    error_status integer,
    created_at timestamp with time zone NOT NULL,
    completed_at timestamp with time zone,
    CONSTRAINT iam_mutation_requests_status_check CHECK ((status = ANY (ARRAY['requested'::text, 'succeeded'::text, 'failed'::text, 'unknown'::text])))
);
CREATE TABLE public.job_run_requests (
    organization_id uuid NOT NULL,
    origin text NOT NULL,
    resource_id uuid NOT NULL,
    request_id uuid NOT NULL,
    request_hash text NOT NULL,
    status text NOT NULL,
    response_json jsonb,
    correlation_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT job_run_requests_origin_check CHECK ((origin = ANY (ARRAY['managed'::text, 'external'::text]))),
    CONSTRAINT job_run_requests_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'submitted'::text, 'submission_unknown'::text, 'failed'::text])))
);
CREATE TABLE public.managed_resources (
    organization_id uuid NOT NULL,
    environment_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    resource_type text NOT NULL,
    name text NOT NULL,
    compute_driver text,
    spec jsonb NOT NULL,
    applied_spec jsonb,
    status text NOT NULL,
    console_url text,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    adoption jsonb,
    released_at timestamp with time zone,
    CONSTRAINT managed_resource_adoption_service CHECK (((adoption IS NULL) OR ((resource_type = 'service'::text) AND (NOT (compute_driver IS DISTINCT FROM 'cloud_run'::text)) AND (jsonb_typeof(adoption) = 'object'::text) AND ((adoption #>> '{identity,projectId}'::text[]) IS NOT NULL) AND ((adoption #>> '{identity,region}'::text[]) IS NOT NULL) AND ((adoption #>> '{identity,nativeName}'::text[]) IS NOT NULL)))),
    CONSTRAINT managed_resource_release_adopted CHECK (((released_at IS NULL) OR (adoption IS NOT NULL))),
    CONSTRAINT managed_resources_compute_driver_check CHECK ((compute_driver = 'cloud_run'::text)),
    CONSTRAINT managed_resources_resource_type_check CHECK ((resource_type = ANY (ARRAY['service'::text, 'job'::text, 'database'::text, 'secret'::text, 'bucket'::text]))),
    CONSTRAINT managed_resources_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'healthy'::text, 'failed'::text])))
);
CREATE TABLE public.operation_provider_steps (
    organization_id uuid NOT NULL,
    operation_id uuid NOT NULL,
    step_key text NOT NULL,
    attempt_id uuid NOT NULL,
    state text NOT NULL,
    provider_operation_project text,
    provider_operation_name text,
    submission_started_at timestamp with time zone NOT NULL,
    provider_submitted_at timestamp with time zone,
    terminal_snapshot jsonb,
    last_error_code text,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT operation_provider_steps_check CHECK (((provider_operation_project IS NULL) = (provider_operation_name IS NULL))),
    CONSTRAINT operation_provider_steps_state_check CHECK ((state = ANY (ARRAY['submitting'::text, 'submitted'::text, 'succeeded'::text, 'failed'::text, 'submission_unknown'::text])))
);
CREATE TABLE public.operation_transfer_grants (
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
    state text NOT NULL,
    lease_token uuid,
    lease_expires_at timestamp with time zone,
    attempt_count integer DEFAULT 0 NOT NULL,
    next_attempt_at timestamp with time zone,
    last_error_code text,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    cleaned_at timestamp with time zone,
    CONSTRAINT operation_transfer_grants_state_check CHECK ((state = ANY (ARRAY['planned'::text, 'applying'::text, 'active'::text, 'cleanup_pending'::text, 'cleaned'::text, 'recovery_required'::text])))
);
CREATE TABLE public.operations (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    operation_type text NOT NULL,
    ownership text NOT NULL,
    resource_id uuid NOT NULL,
    resource_name text NOT NULL,
    cloud_target_id uuid NOT NULL,
    application_id uuid,
    environment_id uuid,
    target_environment_name text,
    status text NOT NULL,
    preview_summary text,
    parameters jsonb DEFAULT '{}'::jsonb NOT NULL,
    logs text[] DEFAULT '{}'::text[] NOT NULL,
    exit_code integer,
    result jsonb,
    error_message text,
    confirmation_token uuid,
    confirmed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    completed_at timestamp with time zone,
    worker_lease_token uuid,
    worker_lease_expires_at timestamp with time zone,
    reconcile_after timestamp with time zone,
    reconciliation jsonb,
    requested_by text,
    requested_role text,
    confirmed_by text,
    drift_execution_started_at timestamp with time zone,
    drift_external_identity jsonb,
    CONSTRAINT bucket_operation_parameters_check CHECK (((operation_type <> ALL (ARRAY['bucket_delete'::text, 'bucket_empty_and_delete'::text])) OR (((ownership = 'external'::text) AND ((parameters ->> 'projectId'::text) ~ '^[a-z][a-z0-9-]{4,28}[a-z0-9]$'::text) AND ((parameters ->> 'requestId'::text) ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'::text) AND (jsonb_typeof((parameters -> 'expectedIdentity'::text)) = 'object'::text) AND ((parameters #>> '{expectedIdentity,projectId}'::text[]) = (parameters ->> 'projectId'::text)) AND ((parameters #>> '{expectedIdentity,bucketName}'::text[]) = resource_name) AND (jsonb_typeof((parameters #> '{expectedIdentity,projectNumber}'::text[])) = 'string'::text) AND ((parameters #>> '{expectedIdentity,projectNumber}'::text[]) ~ '^[1-9][0-9]*$'::text) AND ((parameters #>> '{expectedIdentity,timeCreated}'::text[]) ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'::text) AND (jsonb_typeof((parameters -> 'expectedMetageneration'::text)) = 'string'::text) AND ((parameters ->> 'expectedMetageneration'::text) ~ '^[1-9][0-9]*$'::text) AND ((parameters ->> 'bucketNameConfirmation'::text) = resource_name) AND ((parameters -> 'externalWriteConfirmed'::text) = 'true'::jsonb) AND ((parameters -> 'emptyBeforeDelete'::text) = to_jsonb((operation_type = 'bucket_empty_and_delete'::text))) AND (jsonb_typeof((parameters -> 'protectedEnvironmentConfirmations'::text)) = 'array'::text)) IS TRUE))),
    CONSTRAINT operations_operation_type_check CHECK ((operation_type = ANY (ARRAY['job_run'::text, 'db_backup'::text, 'db_restore'::text, 'db_clone'::text, 'db_start'::text, 'db_stop'::text, 'db_restart'::text, 'db_failover'::text, 'db_export'::text, 'db_import'::text, 'db_promote_replica'::text, 'service_traffic_update'::text, 'service_rollback'::text, 'external_revision_rollback'::text, 'external_secret_rotate'::text, 'bucket_delete'::text, 'bucket_empty_and_delete'::text, 'db_backup_delete'::text]))),
    CONSTRAINT operations_ownership_check CHECK ((ownership = ANY (ARRAY['managed'::text, 'external'::text]))),
    CONSTRAINT operations_status_check CHECK ((status = ANY (ARRAY['awaiting_confirmation'::text, 'queued'::text, 'running'::text, 'succeeded'::text, 'failed'::text])))
);
CREATE TABLE public.organizations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL
);
CREATE TABLE public.project_architectures (
    organization_id uuid NOT NULL,
    cloud_target_id uuid NOT NULL,
    discovered_at timestamp with time zone NOT NULL,
    snapshot jsonb NOT NULL
);
CREATE TABLE public.resource_ownership_changes (
    organization_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    environment_id uuid,
    cloud_target_id uuid NOT NULL,
    actor text NOT NULL,
    request_id text NOT NULL,
    request_digest text NOT NULL,
    action text NOT NULL,
    status text NOT NULL,
    project_id text NOT NULL,
    region text NOT NULL,
    native_name text NOT NULL,
    managed_resource_id uuid NOT NULL,
    external_resource_id uuid,
    preview jsonb,
    preview_digest text,
    execution_metadata jsonb,
    receipt jsonb,
    expires_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    completed_at timestamp with time zone,
    error_message text,
    CONSTRAINT ownership_change_environment_required CHECK (((environment_id IS NOT NULL) OR (status = ANY (ARRAY['succeeded'::text, 'failed'::text, 'cancelled'::text, 'expired'::text])))),
    CONSTRAINT resource_ownership_changes_action_check CHECK ((action = ANY (ARRAY['adopt'::text, 'release'::text]))),
    CONSTRAINT resource_ownership_changes_status_check CHECK ((status = ANY (ARRAY['planning'::text, 'awaiting_confirmation'::text, 'executing'::text, 'recovery_required'::text, 'succeeded'::text, 'failed'::text, 'cancelled'::text, 'expired'::text])))
);
CREATE TABLE public.service_traffic_controls (
    organization_id uuid NOT NULL,
    project_id text NOT NULL,
    region text NOT NULL,
    native_name text NOT NULL,
    external_writes_enabled boolean DEFAULT false NOT NULL,
    external_writes_updated_by text,
    external_writes_updated_at timestamp with time zone,
    auto_promote_paused boolean DEFAULT false NOT NULL,
    promotion_generation integer DEFAULT 0 NOT NULL,
    paused_reason text,
    paused_at timestamp with time zone,
    last_verified_traffic jsonb,
    previous_traffic jsonb,
    last_operation_id uuid,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);
CREATE TABLE public.soldeck_migrations (
    version integer NOT NULL
);
CREATE TABLE public.structural_changes (
    organization_id uuid NOT NULL,
    environment_id uuid NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    resource_id uuid NOT NULL,
    action text NOT NULL,
    status text NOT NULL,
    diff_summary jsonb,
    plan_output text,
    plan_ref text,
    confirmation_token uuid,
    confirmed_at timestamp with time zone,
    error_message text,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    completed_at timestamp with time zone,
    recovery_reason text,
    recovery_plan_ref text,
    held_for_admin_mutation_id uuid,
    github_deploy jsonb,
    drift_apply_started_at timestamp with time zone,
    CONSTRAINT structural_changes_action_check CHECK ((action = ANY (ARRAY['plan_apply'::text, 'destroy'::text]))),
    CONSTRAINT structural_changes_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'planning'::text, 'awaiting_confirmation'::text, 'applying'::text, 'succeeded'::text, 'failed'::text, 'recovery_required'::text])))
);
CREATE TABLE public.target_capability_checks (
    organization_id uuid NOT NULL,
    cloud_target_id uuid NOT NULL,
    execution_principal text NOT NULL,
    catalog_version integer NOT NULL,
    capabilities jsonb,
    apis jsonb,
    policy jsonb,
    service_accounts jsonb,
    observed_at timestamp with time zone,
    attempted_at timestamp with time zone,
    next_check_at timestamp with time zone,
    refresh_token uuid,
    refresh_expires_at timestamp with time zone,
    invalidated_at timestamp with time zone
);
CREATE TABLE public.target_discovery_schedules (
    organization_id uuid NOT NULL,
    cloud_target_id uuid NOT NULL,
    enabled boolean DEFAULT false NOT NULL,
    interval_minutes integer DEFAULT 1440 NOT NULL,
    next_run_at timestamp with time zone,
    last_enqueued_at timestamp with time zone,
    last_discovery_id uuid,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_by text DEFAULT 'system'::text NOT NULL,
    CONSTRAINT target_discovery_schedules_check CHECK (((NOT enabled) OR (next_run_at IS NOT NULL))),
    CONSTRAINT target_discovery_schedules_interval_minutes_check CHECK (((interval_minutes >= 15) AND (interval_minutes <= 10080)))
);
CREATE TABLE public.worker_heartbeats (
    organization_id uuid NOT NULL,
    worker_id uuid NOT NULL,
    schema_version integer NOT NULL,
    started_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    last_seen_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    stopped_at timestamp with time zone,
    provisioning_configured boolean DEFAULT false NOT NULL,
    CONSTRAINT worker_heartbeats_schema_version_check CHECK ((schema_version > 0))
);
-- Data for Name: applications; Type: TABLE DATA; Schema: public; Owner: -
INSERT INTO public.applications (organization_id, id, name) VALUES ('00000000-0000-4000-8000-000000000001', '334605fd-d40f-4fc0-9472-6e9ba4045047', 'upgrade-app');
-- Data for Name: audit_log; Type: TABLE DATA; Schema: public; Owner: -
INSERT INTO public.audit_log (organization_id, id, cloud_target_id, actor, action, outcome, details, occurred_at, application_id, environment_id) OVERRIDING SYSTEM VALUE VALUES ('00000000-0000-4000-8000-000000000001', 1, 'a8b53060-2c5a-4299-8af7-c22ea4ef3776', 'local operator', 'registered', 'succeeded', '{"projectId": "r16-upgrade-fixture", "displayName": "Upgrade fixture", "defaultRegion": "europe-west1"}', '2026-12-05 20:37:52.145633+00', NULL, NULL);
INSERT INTO public.audit_log (organization_id, id, cloud_target_id, actor, action, outcome, details, occurred_at, application_id, environment_id) OVERRIDING SYSTEM VALUE VALUES ('00000000-0000-4000-8000-000000000001', 2, NULL, 'local operator', 'application_created', 'succeeded', '{"name": "upgrade-app"}', '2026-12-05 20:37:52.212367+00', '334605fd-d40f-4fc0-9472-6e9ba4045047', NULL);
INSERT INTO public.audit_log (organization_id, id, cloud_target_id, actor, action, outcome, details, occurred_at, application_id, environment_id) OVERRIDING SYSTEM VALUE VALUES ('00000000-0000-4000-8000-000000000001', 3, 'a8b53060-2c5a-4299-8af7-c22ea4ef3776', 'local operator', 'environment_created', 'succeeded', '{"name": "staging", "protectionTier": "protected"}', '2026-12-05 20:37:52.280775+00', '334605fd-d40f-4fc0-9472-6e9ba4045047', '8be16f81-c31a-4a0c-850d-955181fd74b5');
-- Data for Name: billing_cost_snapshots; Type: TABLE DATA; Schema: public; Owner: -
-- Data for Name: billing_export_configs; Type: TABLE DATA; Schema: public; Owner: -
-- Data for Name: blueprint_launch_resources; Type: TABLE DATA; Schema: public; Owner: -
-- Data for Name: blueprint_launches; Type: TABLE DATA; Schema: public; Owner: -
-- Data for Name: bucket_discovery_tombstones; Type: TABLE DATA; Schema: public; Owner: -
-- Data for Name: cloud_audits; Type: TABLE DATA; Schema: public; Owner: -
-- Data for Name: cloud_targets; Type: TABLE DATA; Schema: public; Owner: -
INSERT INTO public.cloud_targets (organization_id, id, project_id, display_name, default_region, status, diagnostics, verification_id, disconnected_at, last_discovered_at) VALUES ('00000000-0000-4000-8000-000000000001', 'a8b53060-2c5a-4299-8af7-c22ea4ef3776', 'r16-upgrade-fixture', 'Upgrade fixture', 'europe-west1', 'unverified', '{}', NULL, NULL, NULL);
-- Data for Name: database_admin_mutations; Type: TABLE DATA; Schema: public; Owner: -
-- Data for Name: database_backups; Type: TABLE DATA; Schema: public; Owner: -
-- Data for Name: deployment_sources; Type: TABLE DATA; Schema: public; Owner: -
-- Data for Name: deployments; Type: TABLE DATA; Schema: public; Owner: -
-- Data for Name: discovery_comparisons; Type: TABLE DATA; Schema: public; Owner: -
-- Data for Name: discovery_runs; Type: TABLE DATA; Schema: public; Owner: -
-- Data for Name: discovery_snapshots; Type: TABLE DATA; Schema: public; Owner: -
-- Data for Name: drift_review_items; Type: TABLE DATA; Schema: public; Owner: -
-- Data for Name: environment_teardowns; Type: TABLE DATA; Schema: public; Owner: -
-- Data for Name: environments; Type: TABLE DATA; Schema: public; Owner: -
INSERT INTO public.environments (organization_id, id, application_id, cloud_target_id, name, protection_tier) VALUES ('00000000-0000-4000-8000-000000000001', '8be16f81-c31a-4a0c-850d-955181fd74b5', '334605fd-d40f-4fc0-9472-6e9ba4045047', 'a8b53060-2c5a-4299-8af7-c22ea4ef3776', 'staging', 'protected');
-- Data for Name: external_resources; Type: TABLE DATA; Schema: public; Owner: -
-- Data for Name: github_app_installations; Type: TABLE DATA; Schema: public; Owner: -
-- Data for Name: iam_mutation_requests; Type: TABLE DATA; Schema: public; Owner: -
-- Data for Name: job_run_requests; Type: TABLE DATA; Schema: public; Owner: -
-- Data for Name: managed_resources; Type: TABLE DATA; Schema: public; Owner: -
-- Data for Name: operation_provider_steps; Type: TABLE DATA; Schema: public; Owner: -
-- Data for Name: operation_transfer_grants; Type: TABLE DATA; Schema: public; Owner: -
-- Data for Name: operations; Type: TABLE DATA; Schema: public; Owner: -
-- Data for Name: organizations; Type: TABLE DATA; Schema: public; Owner: -
INSERT INTO public.organizations (id, name) VALUES ('00000000-0000-4000-8000-000000000001', 'Default Organization');
-- Data for Name: project_architectures; Type: TABLE DATA; Schema: public; Owner: -
-- Data for Name: resource_ownership_changes; Type: TABLE DATA; Schema: public; Owner: -
-- Data for Name: service_traffic_controls; Type: TABLE DATA; Schema: public; Owner: -
-- Data for Name: soldeck_migrations; Type: TABLE DATA; Schema: public; Owner: -
INSERT INTO public.soldeck_migrations (version) VALUES (1);
INSERT INTO public.soldeck_migrations (version) VALUES (2);
INSERT INTO public.soldeck_migrations (version) VALUES (3);
INSERT INTO public.soldeck_migrations (version) VALUES (4);
INSERT INTO public.soldeck_migrations (version) VALUES (8);
INSERT INTO public.soldeck_migrations (version) VALUES (6);
INSERT INTO public.soldeck_migrations (version) VALUES (7);
INSERT INTO public.soldeck_migrations (version) VALUES (9);
INSERT INTO public.soldeck_migrations (version) VALUES (10);
INSERT INTO public.soldeck_migrations (version) VALUES (11);
INSERT INTO public.soldeck_migrations (version) VALUES (12);
INSERT INTO public.soldeck_migrations (version) VALUES (13);
INSERT INTO public.soldeck_migrations (version) VALUES (14);
INSERT INTO public.soldeck_migrations (version) VALUES (15);
INSERT INTO public.soldeck_migrations (version) VALUES (16);
INSERT INTO public.soldeck_migrations (version) VALUES (17);
INSERT INTO public.soldeck_migrations (version) VALUES (18);
INSERT INTO public.soldeck_migrations (version) VALUES (19);
INSERT INTO public.soldeck_migrations (version) VALUES (20);
INSERT INTO public.soldeck_migrations (version) VALUES (21);
INSERT INTO public.soldeck_migrations (version) VALUES (23);
INSERT INTO public.soldeck_migrations (version) VALUES (24);
INSERT INTO public.soldeck_migrations (version) VALUES (25);
INSERT INTO public.soldeck_migrations (version) VALUES (26);
INSERT INTO public.soldeck_migrations (version) VALUES (27);
INSERT INTO public.soldeck_migrations (version) VALUES (28);
INSERT INTO public.soldeck_migrations (version) VALUES (29);
INSERT INTO public.soldeck_migrations (version) VALUES (30);
INSERT INTO public.soldeck_migrations (version) VALUES (31);
INSERT INTO public.soldeck_migrations (version) VALUES (32);
INSERT INTO public.soldeck_migrations (version) VALUES (33);
INSERT INTO public.soldeck_migrations (version) VALUES (34);
INSERT INTO public.soldeck_migrations (version) VALUES (5);
INSERT INTO public.soldeck_migrations (version) VALUES (22);
INSERT INTO public.soldeck_migrations (version) VALUES (35);
INSERT INTO public.soldeck_migrations (version) VALUES (36);
INSERT INTO public.soldeck_migrations (version) VALUES (37);
INSERT INTO public.soldeck_migrations (version) VALUES (38);
INSERT INTO public.soldeck_migrations (version) VALUES (39);
INSERT INTO public.soldeck_migrations (version) VALUES (40);
INSERT INTO public.soldeck_migrations (version) VALUES (41);
INSERT INTO public.soldeck_migrations (version) VALUES (42);
INSERT INTO public.soldeck_migrations (version) VALUES (43);
INSERT INTO public.soldeck_migrations (version) VALUES (44);
-- Data for Name: structural_changes; Type: TABLE DATA; Schema: public; Owner: -
-- Data for Name: target_capability_checks; Type: TABLE DATA; Schema: public; Owner: -
-- Data for Name: target_discovery_schedules; Type: TABLE DATA; Schema: public; Owner: -
INSERT INTO public.target_discovery_schedules (organization_id, cloud_target_id, enabled, interval_minutes, next_run_at, last_enqueued_at, last_discovery_id, updated_at, updated_by) VALUES ('00000000-0000-4000-8000-000000000001', 'a8b53060-2c5a-4299-8af7-c22ea4ef3776', false, 1440, NULL, NULL, NULL, '2026-12-05 20:37:52.139108+00', 'system');
-- Data for Name: worker_heartbeats; Type: TABLE DATA; Schema: public; Owner: -
SELECT pg_catalog.setval('public.audit_log_id_seq', 3, true);
ALTER TABLE ONLY public.applications
    ADD CONSTRAINT application_name_unique UNIQUE (organization_id, name);
ALTER TABLE ONLY public.applications
    ADD CONSTRAINT applications_pkey PRIMARY KEY (organization_id, id);
ALTER TABLE ONLY public.audit_log
    ADD CONSTRAINT audit_log_pkey PRIMARY KEY (organization_id, id);
ALTER TABLE ONLY public.billing_cost_snapshots
    ADD CONSTRAINT billing_cost_snapshots_pkey PRIMARY KEY (organization_id, cloud_target_id);
ALTER TABLE ONLY public.billing_export_configs
    ADD CONSTRAINT billing_export_configs_pkey PRIMARY KEY (organization_id, cloud_target_id);
ALTER TABLE ONLY public.blueprint_launch_resources
    ADD CONSTRAINT blueprint_launch_resources_organization_id_launch_id_ordina_key UNIQUE (organization_id, launch_id, ordinal);
ALTER TABLE ONLY public.blueprint_launch_resources
    ADD CONSTRAINT blueprint_launch_resources_organization_id_launch_id_resour_key UNIQUE (organization_id, launch_id, resource_key);
ALTER TABLE ONLY public.blueprint_launch_resources
    ADD CONSTRAINT blueprint_launch_resources_pkey PRIMARY KEY (organization_id, launch_id, managed_resource_id);
ALTER TABLE ONLY public.blueprint_launches
    ADD CONSTRAINT blueprint_launches_organization_id_environment_id_id_key UNIQUE (organization_id, environment_id, id);
ALTER TABLE ONLY public.blueprint_launches
    ADD CONSTRAINT blueprint_launches_organization_id_environment_id_request_i_key UNIQUE (organization_id, environment_id, request_id);
ALTER TABLE ONLY public.blueprint_launches
    ADD CONSTRAINT blueprint_launches_organization_id_structural_change_id_key UNIQUE (organization_id, structural_change_id);
ALTER TABLE ONLY public.blueprint_launches
    ADD CONSTRAINT blueprint_launches_pkey PRIMARY KEY (organization_id, id);
ALTER TABLE ONLY public.bucket_discovery_tombstones
    ADD CONSTRAINT bucket_discovery_tombstones_pkey PRIMARY KEY (project_id, bucket_name);
ALTER TABLE ONLY public.cloud_audits
    ADD CONSTRAINT cloud_audits_pkey PRIMARY KEY (organization_id, id);
ALTER TABLE ONLY public.cloud_targets
    ADD CONSTRAINT cloud_targets_pkey PRIMARY KEY (organization_id, id);
ALTER TABLE ONLY public.database_admin_mutations
    ADD CONSTRAINT database_admin_mutations_pkey PRIMARY KEY (organization_id, id);
ALTER TABLE ONLY public.database_backups
    ADD CONSTRAINT database_backups_pkey PRIMARY KEY (organization_id, id);
ALTER TABLE ONLY public.deployment_sources
    ADD CONSTRAINT deployment_sources_pkey PRIMARY KEY (organization_id, environment_id, managed_resource_id);
ALTER TABLE ONLY public.deployments
    ADD CONSTRAINT deployments_pkey PRIMARY KEY (organization_id, id);
ALTER TABLE ONLY public.discovery_comparisons
    ADD CONSTRAINT discovery_comparisons_pkey PRIMARY KEY (organization_id, cloud_target_id, discovery_id);
ALTER TABLE ONLY public.discovery_runs
    ADD CONSTRAINT discovery_runs_pkey PRIMARY KEY (organization_id, cloud_target_id, discovery_id);
ALTER TABLE ONLY public.discovery_snapshots
    ADD CONSTRAINT discovery_snapshots_pkey PRIMARY KEY (organization_id, cloud_target_id, discovery_id);
ALTER TABLE ONLY public.drift_review_items
    ADD CONSTRAINT drift_review_items_organization_id_cloud_target_id_discover_key UNIQUE (organization_id, cloud_target_id, discovery_id, change_key);
ALTER TABLE ONLY public.drift_review_items
    ADD CONSTRAINT drift_review_items_pkey PRIMARY KEY (organization_id, id);
ALTER TABLE ONLY public.environments
    ADD CONSTRAINT environment_name_unique UNIQUE (organization_id, application_id, name);
ALTER TABLE ONLY public.environment_teardowns
    ADD CONSTRAINT environment_teardowns_pkey PRIMARY KEY (organization_id, id);
ALTER TABLE ONLY public.environments
    ADD CONSTRAINT environments_pkey PRIMARY KEY (organization_id, id);
ALTER TABLE ONLY public.external_resources
    ADD CONSTRAINT external_resources_organization_id_cloud_target_id_resource_key UNIQUE (organization_id, cloud_target_id, resource_type, region, native_name);
ALTER TABLE ONLY public.external_resources
    ADD CONSTRAINT external_resources_pkey PRIMARY KEY (organization_id, id);
ALTER TABLE ONLY public.github_app_installations
    ADD CONSTRAINT github_app_installations_organization_id_id_key UNIQUE (organization_id, id);
ALTER TABLE ONLY public.github_app_installations
    ADD CONSTRAINT github_app_installations_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.iam_mutation_requests
    ADD CONSTRAINT iam_mutation_requests_organization_id_request_id_key UNIQUE (organization_id, request_id);
ALTER TABLE ONLY public.iam_mutation_requests
    ADD CONSTRAINT iam_mutation_requests_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.job_run_requests
    ADD CONSTRAINT job_run_requests_pkey PRIMARY KEY (organization_id, origin, resource_id, request_id);
ALTER TABLE ONLY public.managed_resources
    ADD CONSTRAINT managed_resources_organization_id_environment_id_resource_t_key UNIQUE (organization_id, environment_id, resource_type, name);
ALTER TABLE ONLY public.managed_resources
    ADD CONSTRAINT managed_resources_organization_id_unique UNIQUE (organization_id, id);
ALTER TABLE ONLY public.managed_resources
    ADD CONSTRAINT managed_resources_pkey PRIMARY KEY (organization_id, environment_id, id);
ALTER TABLE ONLY public.operation_provider_steps
    ADD CONSTRAINT operation_provider_steps_pkey PRIMARY KEY (organization_id, operation_id, step_key);
ALTER TABLE ONLY public.operation_transfer_grants
    ADD CONSTRAINT operation_transfer_grants_organization_id_operation_id_buck_key UNIQUE (organization_id, operation_id, bucket, member, role);
ALTER TABLE ONLY public.operation_transfer_grants
    ADD CONSTRAINT operation_transfer_grants_pkey PRIMARY KEY (organization_id, operation_id, id);
ALTER TABLE ONLY public.operations
    ADD CONSTRAINT operations_pkey PRIMARY KEY (organization_id, id);
ALTER TABLE ONLY public.organizations
    ADD CONSTRAINT organizations_pkey PRIMARY KEY (id);
ALTER TABLE ONLY public.project_architectures
    ADD CONSTRAINT project_architectures_pkey PRIMARY KEY (organization_id, cloud_target_id);
ALTER TABLE ONLY public.resource_ownership_changes
    ADD CONSTRAINT resource_ownership_changes_organization_id_actor_request_id_key UNIQUE (organization_id, actor, request_id);
ALTER TABLE ONLY public.resource_ownership_changes
    ADD CONSTRAINT resource_ownership_changes_pkey PRIMARY KEY (organization_id, id);
ALTER TABLE ONLY public.service_traffic_controls
    ADD CONSTRAINT service_traffic_controls_pkey PRIMARY KEY (organization_id, project_id, region, native_name);
ALTER TABLE ONLY public.soldeck_migrations
    ADD CONSTRAINT soldeck_migrations_pkey PRIMARY KEY (version);
ALTER TABLE ONLY public.structural_changes
    ADD CONSTRAINT structural_changes_organization_id_environment_id_id_key UNIQUE (organization_id, environment_id, id);
ALTER TABLE ONLY public.structural_changes
    ADD CONSTRAINT structural_changes_pkey PRIMARY KEY (organization_id, id);
ALTER TABLE ONLY public.target_capability_checks
    ADD CONSTRAINT target_capability_checks_pkey PRIMARY KEY (organization_id, cloud_target_id);
ALTER TABLE ONLY public.target_discovery_schedules
    ADD CONSTRAINT target_discovery_schedules_pkey PRIMARY KEY (organization_id, cloud_target_id);
ALTER TABLE ONLY public.worker_heartbeats
    ADD CONSTRAINT worker_heartbeats_pkey PRIMARY KEY (organization_id, worker_id);
CREATE UNIQUE INDEX adopted_service_active_identity ON public.managed_resources USING btree (((adoption #>> '{identity,projectId}'::text[])), ((adoption #>> '{identity,region}'::text[])), ((adoption #>> '{identity,nativeName}'::text[]))) WHERE ((adoption IS NOT NULL) AND (released_at IS NULL));
CREATE INDEX audit_log_environment_recent ON public.audit_log USING btree (organization_id, environment_id, id DESC) WHERE (environment_id IS NOT NULL);
CREATE INDEX blueprint_launch_resources_member_idx ON public.blueprint_launch_resources USING btree (organization_id, managed_resource_id);
CREATE INDEX cloud_audits_target_history ON public.cloud_audits USING btree (organization_id, cloud_target_id, created_at DESC, id);
CREATE INDEX cloud_targets_project_org_id_idx ON public.cloud_targets USING btree (project_id, organization_id, id);
CREATE UNIQUE INDEX connected_cloud_target_project ON public.cloud_targets USING btree (organization_id, project_id) WHERE (disconnected_at IS NULL);
CREATE UNIQUE INDEX database_admin_active_reservation ON public.database_admin_mutations USING btree (project_id, instance_name) WHERE (reservation_released_at IS NULL);
CREATE INDEX database_admin_history ON public.database_admin_mutations USING btree (organization_id, database_id, created_at DESC);
CREATE INDEX database_admin_provider_operation ON public.database_admin_mutations USING btree (provider_operation_project, provider_operation_name) WHERE (provider_operation_name IS NOT NULL);
CREATE INDEX database_admin_reconcile_after ON public.database_admin_mutations USING btree (reconcile_after) WHERE ((reservation_released_at IS NULL) OR (status = 'running'::text) OR (cleanup_state = ANY (ARRAY['pending'::text, 'failed'::text])));
CREATE INDEX database_backups_org_db_idx ON public.database_backups USING btree (organization_id, ownership, database_id, created_at DESC, id);
CREATE UNIQUE INDEX deployment_active_revision ON public.deployments USING btree (organization_id, environment_id, managed_resource_id) WHERE active;
CREATE UNIQUE INDEX deployment_branch_poll_id ON public.deployments USING btree (branch_poll_id) WHERE (branch_poll_id IS NOT NULL);
CREATE INDEX deployment_environment_history ON public.deployments USING btree (organization_id, environment_id, created_at DESC, id DESC);
CREATE INDEX deployment_source_branch_poll_due ON public.deployment_sources USING btree (branch_poll_after, organization_id, environment_id, managed_resource_id) WHERE ((branch_poll_after IS NOT NULL) AND ((config ->> 'pushDetection'::text) = 'poll'::text));
CREATE INDEX deployment_source_github_push ON public.deployment_sources USING btree (github_installation_id, github_repository_id, ((config ->> 'branch'::text))) WHERE (github_installation_id IS NOT NULL);
CREATE INDEX deployment_sources_git_ref ON public.deployment_sources USING btree (organization_id, ((config ->> 'repo'::text)), ((config ->> 'branch'::text)));
CREATE UNIQUE INDEX deployment_webhook_delivery ON public.deployments USING btree (organization_id, environment_id, managed_resource_id, webhook_delivery);
CREATE INDEX deployments_history_order ON public.deployments USING btree (organization_id, environment_id, created_at DESC, id DESC);
CREATE INDEX discovery_runs_pending_phases ON public.discovery_runs USING btree (organization_id, cloud_target_id) WHERE (((inventory ->> 'status'::text) = ANY (ARRAY['queued'::text, 'running'::text])) OR ((architecture ->> 'status'::text) = ANY (ARRAY['queued'::text, 'running'::text])));
CREATE INDEX discovery_runs_target_requested_at ON public.discovery_runs USING btree (organization_id, cloud_target_id, requested_at DESC, discovery_id DESC);
CREATE INDEX discovery_snapshots_requested ON public.discovery_snapshots USING btree (organization_id, cloud_target_id, requested_at, discovery_id);
CREATE INDEX drift_review_queue ON public.drift_review_items USING btree (organization_id, cloud_target_id, observed_at DESC, id DESC);
CREATE INDEX drift_review_queue_status ON public.drift_review_items USING btree (organization_id, cloud_target_id, status, observed_at DESC, id DESC);
CREATE UNIQUE INDEX environment_teardown_active_environment ON public.environment_teardowns USING btree (organization_id, environment_id) WHERE (status = ANY (ARRAY['planning'::text, 'awaiting_confirmation'::text, 'destroying'::text, 'auditing'::text, 'recovery_required'::text]));
CREATE INDEX environment_teardown_history ON public.environment_teardowns USING btree (organization_id, environment_id, created_at DESC, id);
CREATE INDEX external_resources_org_target_idx ON public.external_resources USING btree (organization_id, cloud_target_id);
CREATE INDEX operation_provider_steps_handle ON public.operation_provider_steps USING btree (provider_operation_project, provider_operation_name) WHERE (provider_operation_name IS NOT NULL);
CREATE INDEX operation_transfer_grants_cleanup ON public.operation_transfer_grants USING btree (next_attempt_at) WHERE (added_by_soldeck AND (state <> 'cleaned'::text));
CREATE UNIQUE INDEX operations_active_bucket_unique ON public.operations USING btree (resource_name) WHERE ((operation_type = ANY (ARRAY['bucket_delete'::text, 'bucket_empty_and_delete'::text])) AND (status = ANY (ARRAY['queued'::text, 'awaiting_confirmation'::text, 'running'::text])));
CREATE UNIQUE INDEX operations_active_clone_destination ON public.operations USING btree (organization_id, ((parameters ->> 'targetProjectId'::text)), ((parameters ->> 'targetInstanceName'::text))) WHERE ((operation_type = 'db_clone'::text) AND (status = ANY (ARRAY['awaiting_confirmation'::text, 'queued'::text, 'running'::text])) AND ((parameters ->> 'targetProjectId'::text) IS NOT NULL) AND ((parameters ->> 'targetInstanceName'::text) IS NOT NULL));
CREATE UNIQUE INDEX operations_active_service_traffic_canonical ON public.operations USING btree (organization_id, ((parameters ->> 'projectId'::text)), ((parameters ->> 'region'::text)), resource_name) WHERE ((operation_type = ANY (ARRAY['service_traffic_update'::text, 'service_rollback'::text, 'external_revision_rollback'::text])) AND (status = ANY (ARRAY['awaiting_confirmation'::text, 'queued'::text, 'running'::text])) AND ((parameters ->> 'projectId'::text) IS NOT NULL) AND ((parameters ->> 'region'::text) IS NOT NULL));
CREATE UNIQUE INDEX operations_bucket_request_unique ON public.operations USING btree (organization_id, ((parameters ->> 'requestId'::text))) WHERE (operation_type = ANY (ARRAY['bucket_delete'::text, 'bucket_empty_and_delete'::text]));
CREATE INDEX operations_org_environment_idx ON public.operations USING btree (organization_id, environment_id, created_at DESC, id) WHERE (environment_id IS NOT NULL);
CREATE INDEX operations_org_history_idx ON public.operations USING btree (organization_id, created_at DESC, id);
CREATE INDEX operations_org_resource_idx ON public.operations USING btree (organization_id, resource_id, created_at DESC, id);
CREATE INDEX operations_reconcile_after ON public.operations USING btree (reconcile_after) WHERE (status = 'running'::text);
CREATE UNIQUE INDEX ownership_change_active_environment ON public.resource_ownership_changes USING btree (organization_id, environment_id) WHERE (status = ANY (ARRAY['planning'::text, 'awaiting_confirmation'::text, 'executing'::text, 'recovery_required'::text]));
CREATE UNIQUE INDEX ownership_change_active_service ON public.resource_ownership_changes USING btree (project_id, region, native_name) WHERE (status = ANY (ARRAY['planning'::text, 'awaiting_confirmation'::text, 'executing'::text, 'recovery_required'::text]));
CREATE UNIQUE INDEX structural_change_active_environment ON public.structural_changes USING btree (organization_id, environment_id) WHERE (status = ANY (ARRAY['planning'::text, 'awaiting_confirmation'::text, 'applying'::text, 'recovery_required'::text]));
CREATE INDEX structural_change_environment_history ON public.structural_changes USING btree (organization_id, environment_id, created_at DESC, id);
CREATE UNIQUE INDEX structural_change_github_deploy_request ON public.structural_changes USING btree (organization_id, environment_id, ((github_deploy ->> 'requestId'::text))) WHERE (github_deploy IS NOT NULL);
CREATE INDEX target_discovery_schedules_due ON public.target_discovery_schedules USING btree (next_run_at, organization_id, cloud_target_id) WHERE enabled;
CREATE INDEX worker_heartbeats_active ON public.worker_heartbeats USING btree (organization_id, last_seen_at DESC) WHERE (stopped_at IS NULL);
CREATE TRIGGER audit_log_append_only BEFORE DELETE OR UPDATE OR TRUNCATE ON public.audit_log FOR EACH STATEMENT EXECUTE FUNCTION public.reject_audit_log_mutation();
CREATE TRIGGER discovery_comparison_immutable BEFORE DELETE OR UPDATE ON public.discovery_comparisons FOR EACH ROW EXECUTE FUNCTION public.prevent_discovery_history_mutation();
CREATE TRIGGER discovery_snapshot_immutable BEFORE DELETE OR UPDATE ON public.discovery_snapshots FOR EACH ROW EXECUTE FUNCTION public.prevent_discovery_history_mutation();
CREATE TRIGGER drift_deployment_rollout BEFORE INSERT OR UPDATE OF status ON public.deployments FOR EACH ROW EXECUTE FUNCTION public.record_drift_deployment_rollout();
CREATE TRIGGER drift_operation_execution BEFORE INSERT OR UPDATE OF status ON public.operations FOR EACH ROW EXECUTE FUNCTION public.record_drift_operation_execution();
CREATE TRIGGER drift_structural_apply BEFORE INSERT OR UPDATE OF status ON public.structural_changes FOR EACH ROW EXECUTE FUNCTION public.record_drift_structural_apply();
CREATE TRIGGER drift_teardown_resources BEFORE INSERT OR UPDATE OF status ON public.environment_teardowns FOR EACH ROW EXECUTE FUNCTION public.record_drift_teardown_resources();
CREATE TRIGGER ownership_mutation_start BEFORE UPDATE OF execution_metadata ON public.resource_ownership_changes FOR EACH ROW EXECUTE FUNCTION public.record_ownership_mutation_start();
ALTER TABLE ONLY public.applications
    ADD CONSTRAINT applications_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);
ALTER TABLE ONLY public.audit_log
    ADD CONSTRAINT audit_log_organization_id_cloud_target_id_fkey FOREIGN KEY (organization_id, cloud_target_id) REFERENCES public.cloud_targets(organization_id, id);
ALTER TABLE ONLY public.billing_cost_snapshots
    ADD CONSTRAINT billing_cost_snapshots_organization_id_cloud_target_id_fkey FOREIGN KEY (organization_id, cloud_target_id) REFERENCES public.cloud_targets(organization_id, id) ON DELETE CASCADE;
ALTER TABLE ONLY public.billing_export_configs
    ADD CONSTRAINT billing_export_configs_organization_id_cloud_target_id_fkey FOREIGN KEY (organization_id, cloud_target_id) REFERENCES public.cloud_targets(organization_id, id) ON DELETE CASCADE;
ALTER TABLE ONLY public.blueprint_launches
    ADD CONSTRAINT blueprint_launch_change_environment_fkey FOREIGN KEY (organization_id, environment_id, structural_change_id) REFERENCES public.structural_changes(organization_id, environment_id, id) ON DELETE CASCADE;
ALTER TABLE ONLY public.blueprint_launches
    ADD CONSTRAINT blueprint_launches_organization_id_environment_id_fkey FOREIGN KEY (organization_id, environment_id) REFERENCES public.environments(organization_id, id);
ALTER TABLE ONLY public.blueprint_launch_resources
    ADD CONSTRAINT blueprint_member_launch_environment_fkey FOREIGN KEY (organization_id, environment_id, launch_id) REFERENCES public.blueprint_launches(organization_id, environment_id, id) ON DELETE CASCADE;
ALTER TABLE ONLY public.blueprint_launch_resources
    ADD CONSTRAINT blueprint_member_resource_environment_fkey FOREIGN KEY (organization_id, environment_id, managed_resource_id) REFERENCES public.managed_resources(organization_id, environment_id, id) ON DELETE CASCADE;
ALTER TABLE ONLY public.cloud_audits
    ADD CONSTRAINT cloud_audits_organization_id_cloud_target_id_fkey FOREIGN KEY (organization_id, cloud_target_id) REFERENCES public.cloud_targets(organization_id, id);
ALTER TABLE ONLY public.cloud_targets
    ADD CONSTRAINT cloud_targets_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);
ALTER TABLE ONLY public.database_admin_mutations
    ADD CONSTRAINT database_admin_mutations_organization_id_application_id_fkey FOREIGN KEY (organization_id, application_id) REFERENCES public.applications(organization_id, id) ON DELETE SET NULL (application_id);
ALTER TABLE ONLY public.database_admin_mutations
    ADD CONSTRAINT database_admin_mutations_organization_id_cloud_target_id_fkey FOREIGN KEY (organization_id, cloud_target_id) REFERENCES public.cloud_targets(organization_id, id);
ALTER TABLE ONLY public.database_admin_mutations
    ADD CONSTRAINT database_admin_mutations_organization_id_environment_id_fkey FOREIGN KEY (organization_id, environment_id) REFERENCES public.environments(organization_id, id) ON DELETE SET NULL (environment_id);
ALTER TABLE ONLY public.database_admin_mutations
    ADD CONSTRAINT database_admin_mutations_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);
ALTER TABLE ONLY public.database_backups
    ADD CONSTRAINT database_backups_organization_id_cloud_target_id_fkey FOREIGN KEY (organization_id, cloud_target_id) REFERENCES public.cloud_targets(organization_id, id);
ALTER TABLE ONLY public.database_backups
    ADD CONSTRAINT database_backups_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);
ALTER TABLE ONLY public.database_backups
    ADD CONSTRAINT database_backups_organization_id_operation_id_fkey FOREIGN KEY (organization_id, operation_id) REFERENCES public.operations(organization_id, id);
ALTER TABLE ONLY public.deployment_sources
    ADD CONSTRAINT deployment_source_github_ownership FOREIGN KEY (organization_id, github_installation_id) REFERENCES public.github_app_installations(organization_id, id);
ALTER TABLE ONLY public.deployment_sources
    ADD CONSTRAINT deployment_sources_organization_id_environment_id_managed__fkey FOREIGN KEY (organization_id, environment_id, managed_resource_id) REFERENCES public.managed_resources(organization_id, environment_id, id) ON DELETE CASCADE;
ALTER TABLE ONLY public.deployments
    ADD CONSTRAINT deployments_organization_id_environment_id_managed_resourc_fkey FOREIGN KEY (organization_id, environment_id, managed_resource_id) REFERENCES public.managed_resources(organization_id, environment_id, id) ON DELETE CASCADE;
ALTER TABLE ONLY public.discovery_comparisons
    ADD CONSTRAINT discovery_comparisons_organization_id_cloud_target_id_disc_fkey FOREIGN KEY (organization_id, cloud_target_id, discovery_id) REFERENCES public.discovery_snapshots(organization_id, cloud_target_id, discovery_id);
ALTER TABLE ONLY public.discovery_comparisons
    ADD CONSTRAINT discovery_comparisons_organization_id_cloud_target_id_prev_fkey FOREIGN KEY (organization_id, cloud_target_id, previous_discovery_id) REFERENCES public.discovery_snapshots(organization_id, cloud_target_id, discovery_id);
ALTER TABLE ONLY public.discovery_runs
    ADD CONSTRAINT discovery_runs_organization_id_cloud_target_id_fkey FOREIGN KEY (organization_id, cloud_target_id) REFERENCES public.cloud_targets(organization_id, id) ON DELETE CASCADE;
ALTER TABLE ONLY public.discovery_snapshots
    ADD CONSTRAINT discovery_snapshots_organization_id_cloud_target_id_discov_fkey FOREIGN KEY (organization_id, cloud_target_id, discovery_id) REFERENCES public.discovery_runs(organization_id, cloud_target_id, discovery_id);
ALTER TABLE ONLY public.drift_review_items
    ADD CONSTRAINT drift_review_items_organization_id_cloud_target_id_discove_fkey FOREIGN KEY (organization_id, cloud_target_id, discovery_id) REFERENCES public.discovery_comparisons(organization_id, cloud_target_id, discovery_id);
ALTER TABLE ONLY public.environment_teardowns
    ADD CONSTRAINT environment_teardowns_organization_id_environment_id_fkey FOREIGN KEY (organization_id, environment_id) REFERENCES public.environments(organization_id, id) ON DELETE CASCADE;
ALTER TABLE ONLY public.environments
    ADD CONSTRAINT environments_organization_id_application_id_fkey FOREIGN KEY (organization_id, application_id) REFERENCES public.applications(organization_id, id);
ALTER TABLE ONLY public.environments
    ADD CONSTRAINT environments_organization_id_cloud_target_id_fkey FOREIGN KEY (organization_id, cloud_target_id) REFERENCES public.cloud_targets(organization_id, id);
ALTER TABLE ONLY public.environments
    ADD CONSTRAINT environments_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);
ALTER TABLE ONLY public.external_resources
    ADD CONSTRAINT external_resources_organization_id_cloud_target_id_fkey FOREIGN KEY (organization_id, cloud_target_id) REFERENCES public.cloud_targets(organization_id, id);
ALTER TABLE ONLY public.github_app_installations
    ADD CONSTRAINT github_app_installations_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.iam_mutation_requests
    ADD CONSTRAINT iam_mutation_requests_organization_id_cloud_target_id_fkey FOREIGN KEY (organization_id, cloud_target_id) REFERENCES public.cloud_targets(organization_id, id);
ALTER TABLE ONLY public.job_run_requests
    ADD CONSTRAINT job_run_requests_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id) ON DELETE CASCADE;
ALTER TABLE ONLY public.managed_resources
    ADD CONSTRAINT managed_resources_organization_id_environment_id_fkey FOREIGN KEY (organization_id, environment_id) REFERENCES public.environments(organization_id, id) ON DELETE CASCADE;
ALTER TABLE ONLY public.operation_provider_steps
    ADD CONSTRAINT operation_provider_steps_organization_id_operation_id_fkey FOREIGN KEY (organization_id, operation_id) REFERENCES public.operations(organization_id, id);
ALTER TABLE ONLY public.operation_transfer_grants
    ADD CONSTRAINT operation_transfer_grants_organization_id_operation_id_fkey FOREIGN KEY (organization_id, operation_id) REFERENCES public.operations(organization_id, id);
ALTER TABLE ONLY public.operations
    ADD CONSTRAINT operations_organization_id_cloud_target_id_fkey FOREIGN KEY (organization_id, cloud_target_id) REFERENCES public.cloud_targets(organization_id, id);
ALTER TABLE ONLY public.operations
    ADD CONSTRAINT operations_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);
ALTER TABLE ONLY public.resource_ownership_changes
    ADD CONSTRAINT ownership_change_environment_fkey FOREIGN KEY (organization_id, environment_id) REFERENCES public.environments(organization_id, id) ON DELETE SET NULL (environment_id);
ALTER TABLE ONLY public.project_architectures
    ADD CONSTRAINT project_architectures_organization_id_cloud_target_id_fkey FOREIGN KEY (organization_id, cloud_target_id) REFERENCES public.cloud_targets(organization_id, id);
ALTER TABLE ONLY public.resource_ownership_changes
    ADD CONSTRAINT resource_ownership_changes_organization_id_cloud_target_id_fkey FOREIGN KEY (organization_id, cloud_target_id) REFERENCES public.cloud_targets(organization_id, id);
ALTER TABLE ONLY public.structural_changes
    ADD CONSTRAINT structural_changes_organization_id_environment_id_resource_fkey FOREIGN KEY (organization_id, environment_id, resource_id) REFERENCES public.managed_resources(organization_id, environment_id, id) ON DELETE CASCADE;
ALTER TABLE ONLY public.target_capability_checks
    ADD CONSTRAINT target_capability_checks_organization_id_cloud_target_id_fkey FOREIGN KEY (organization_id, cloud_target_id) REFERENCES public.cloud_targets(organization_id, id) ON DELETE CASCADE;
ALTER TABLE ONLY public.target_discovery_schedules
    ADD CONSTRAINT target_discovery_schedules_organization_id_cloud_target_i_fkey1 FOREIGN KEY (organization_id, cloud_target_id, last_discovery_id) REFERENCES public.discovery_runs(organization_id, cloud_target_id, discovery_id);
ALTER TABLE ONLY public.target_discovery_schedules
    ADD CONSTRAINT target_discovery_schedules_organization_id_cloud_target_id_fkey FOREIGN KEY (organization_id, cloud_target_id) REFERENCES public.cloud_targets(organization_id, id);
ALTER TABLE ONLY public.worker_heartbeats
    ADD CONSTRAINT worker_heartbeats_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);

