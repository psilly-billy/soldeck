// Plan JSON for tests of the change preview, with the shape `tofu show -json` gives for a saved plan
// with the google provider (7.x). Shared by plan-setting-changes.test.ts and plan-setting-changes-complete.test.ts.
import type { PlanResourceChange } from '../apps/worker/src/plan-setting-changes';

// The change preview lists, under each resource line, the settings that change. The plan JSON below
// has the shape `tofu show -json` gives for a saved plan with the google provider (7.x): blocks are
// lists of one object, `after_unknown` marks values known only after applying (they are left out of
// `after`), `before_sensitive`/`after_sensitive` mark values that must never be shown, and
// `resource_drift` holds what changed in Google Cloud since Soldeck's last apply.

export const ownership = { 'managed-by': 'soldeck', 'soldeck-env': 'env-1', 'soldeck-org': 'org-1' };
export const SOLDECK_ACCOUNT = 'sdw-0123456789abcdef0123456789@example-project.iam.gserviceaccount.com';
export const env = (name: string, value: string) => ({ name, value, value_source: [] });
export const secretEnv = (name: string, secret: string) => ({ name, value: '', value_source: [{ secret_key_ref: [{ secret, version: 'latest' }] }] });

export function service(state: { max?: number; min?: number; memory?: string; cpu?: string; port?: number; account?: string; timeout?: string;
  env?: unknown[]; vpc?: boolean; revision?: string | null; image?: string; labels?: Record<string, string> } = {}) {
  return {
    name: 'web', location: 'europe-west1', project: 'example-project', description: '', ingress: 'INGRESS_TRAFFIC_ALL',
    launch_stage: 'GA', client: null, client_version: null, custom_audiences: null, default_uri_disabled: false,
    deletion_protection: false, invoker_iam_disabled: false, etag: '"etag-1"', generation: '1', observed_generation: '1',
    create_time: '2026-12-09T18:33:10Z', update_time: '2026-12-09T18:33:10Z', uid: 'uid-1',
    uri: 'https://web-abc-ew.a.run.app', urls: ['https://web-abc-ew.a.run.app'], reconciling: false,
    latest_ready_revision: 'projects/example-project/locations/europe-west1/services/web/revisions/web-00001-abc',
    latest_created_revision: 'projects/example-project/locations/europe-west1/services/web/revisions/web-00001-abc',
    conditions: [{ type: 'RoutesReady', state: 'CONDITION_SUCCEEDED' }], terminal_condition: [{ type: 'Ready', state: 'CONDITION_SUCCEEDED' }],
    labels: state.labels ?? ownership, effective_labels: { ...state.labels ?? ownership, 'goog-terraform-provisioned': 'true' },
    terraform_labels: state.labels ?? ownership, annotations: null, effective_annotations: {},
    binary_authorization: [], build_config: [], scaling: [{ min_instance_count: 0, manual_instance_count: 0, scaling_mode: '' }],
    traffic: [{ type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST', revision: '', percent: 100, tag: '' }], traffic_statuses: [],
    template: [{
      revision: state.revision ?? null, service_account: state.account ?? SOLDECK_ACCOUNT, timeout: state.timeout ?? '300s',
      max_instance_request_concurrency: 80, execution_environment: '', session_affinity: false, encryption_key: '',
      annotations: {}, labels: ownership, gpu_zonal_redundancy_disabled: false,
      scaling: [{ min_instance_count: state.min ?? 0, max_instance_count: state.max ?? 1 }],
      containers: [{
        name: '', image: state.image ?? 'europe-docker.pkg.dev/example-project/apps/web@sha256:aaa', args: [], command: [], working_dir: '',
        depends_on: [], base_image_uri: '', build_info: [], env: state.env ?? [env('API_URL', 'https://api.example.test')],
        ports: [{ container_port: state.port ?? 8080, name: 'http1' }],
        resources: [{ cpu_idle: true, startup_cpu_boost: false, limits: { cpu: state.cpu ?? '1', memory: state.memory ?? '512Mi' } }],
        startup_probe: [{ failure_threshold: 1, period_seconds: 240, timeout_seconds: 240, tcp_socket: [{ port: 8080 }] }],
        liveness_probe: [], volume_mounts: [],
      }],
      volumes: [], node_selector: [], service_mesh: [],
      vpc_access: state.vpc ? [{ connector: '', egress: 'PRIVATE_RANGES_ONLY', network_interfaces: [{ network: 'env-1', subnetwork: 'env-1', tags: [] }] }] : [],
    }],
  };
}
/** What OpenTofu leaves out of `after` for a Cloud Run update: output-only fields known after applying. */
export const serviceUnknown = {
  etag: true, generation: true, observed_generation: true, update_time: true, conditions: true, terminal_condition: true,
  latest_ready_revision: true, latest_created_revision: true, reconciling: true,
};
export function withoutUnknown<T extends Record<string, unknown>>(value: T, unknown: Record<string, unknown>): T {
  const copy = { ...value };
  for (const key of Object.keys(unknown)) delete copy[key];
  return copy;
}

export function job(state: { retries?: number; timeout?: string; memory?: string; env?: unknown[]; command?: string[] } = {}) {
  return {
    name: 'nightly', location: 'europe-west1', project: 'example-project', client: null, client_version: null, etag: '"e"', generation: '3',
    launch_stage: 'GA', labels: ownership, effective_labels: ownership, terraform_labels: ownership, annotations: null,
    deletion_protection: false, execution_count: 4, latest_created_execution: [{ name: 'nightly-x' }], uid: 'u', create_time: 't', update_time: 't',
    template: [{ task_count: 1, parallelism: 0, labels: ownership, annotations: {}, template: [{
      service_account: SOLDECK_ACCOUNT, max_retries: state.retries ?? 3, timeout: state.timeout ?? '600s',
      execution_environment: 'EXECUTION_ENVIRONMENT_GEN2', encryption_key: '', volumes: [], vpc_access: [], node_selector: [],
      containers: [{ name: '', image: 'europe-docker.pkg.dev/example-project/apps/job@sha256:bbb', args: [], command: state.command ?? [],
        working_dir: '', ports: [], volume_mounts: [], depends_on: [],
        env: state.env ?? [env('MODE', 'full'), secretEnv('DB_PASSWORD', 'db-password')],
        resources: [{ limits: { cpu: '1', memory: state.memory ?? '512Mi' } }] }],
    }] }],
  };
}

export function database(state: { tier?: string; disk?: number; protection?: boolean; flags?: { name: string; value: string }[];
  backups?: boolean; window?: unknown[] } = {}) {
  return {
    name: 'orders', database_version: 'POSTGRES_16', region: 'europe-west1', project: 'example-project',
    deletion_protection: state.protection ?? true, master_instance_name: '', root_password: null, instance_type: 'CLOUD_SQL_INSTANCE',
    connection_name: 'example-project:europe-west1:orders', ip_address: [{ ip_address: '10.0.0.3', type: 'PRIVATE' }],
    private_ip_address: '10.0.0.3', public_ip_address: '', self_link: 'https://sqladmin.googleapis.com/sql/v1beta4/projects/example-project/instances/orders',
    service_account_email_address: 'p123-abc@gcp-sa-cloud-sql.iam.gserviceaccount.com', server_ca_cert: [{ cert: 'CERT' }],
    available_maintenance_versions: [], maintenance_version: 'POSTGRES_16_4.R20240910.01_02', replica_names: [], dns_name: '',
    encryption_key_name: '', replica_configuration: [], restore_backup_context: [], clone: [], psc_service_attachment_link: '',
    settings: [{
      tier: state.tier ?? 'db-f1-micro', edition: 'ENTERPRISE', availability_type: 'ZONAL', disk_size: state.disk ?? 10,
      disk_type: 'PD_SSD', disk_autoresize: true, disk_autoresize_limit: 100, activation_policy: 'ALWAYS', pricing_plan: 'PER_USE',
      deletion_protection_enabled: state.protection ?? true, user_labels: ownership, version: 7, collation: '', connector_enforcement: 'NOT_REQUIRED',
      time_zone: '', retain_backups_on_delete: false, enable_dataplex_integration: false, enable_google_ml_integration: false,
      backup_configuration: [{
        enabled: state.backups ?? true, start_time: '03:00', point_in_time_recovery_enabled: false, transaction_log_retention_days: 7,
        binary_log_enabled: false, location: '', backup_retention_settings: [{ retained_backups: 7, retention_unit: 'COUNT' }],
      }],
      database_flags: state.flags ?? [{ name: 'cloudsql.iam_authentication', value: 'on' }],
      ip_configuration: [{ ipv4_enabled: false, private_network: 'projects/example-project/global/networks/env-1', ssl_mode: 'ENCRYPTED_ONLY',
        authorized_networks: [], allocated_ip_range: '', enable_private_path_for_google_cloud_services: false, psc_config: [], server_ca_mode: '' }],
      location_preference: [{ zone: 'europe-west1-b', follow_gae_application: '', secondary_zone: '' }],
      maintenance_window: state.window ?? [], insights_config: [], password_validation_policy: [], data_cache_config: [],
      active_directory_config: [], deny_maintenance_period: [], sql_server_audit_config: [], advanced_machine_features: [],
    }],
  };
}
export const databaseSensitive = { root_password: true, server_ca_cert: [{}], settings: [{}] };

export function bucket(state: { versioning?: boolean; labels?: Record<string, string>; rules?: unknown[]; storageClass?: string } = {}) {
  return {
    name: 'media-files', location: 'EUROPE-WEST1', project: 'example-project', storage_class: state.storageClass ?? 'STANDARD',
    labels: { ...state.labels ?? { team: 'web' }, ...ownership }, effective_labels: { ...state.labels ?? { team: 'web' }, ...ownership },
    terraform_labels: { ...state.labels ?? { team: 'web' }, ...ownership }, uniform_bucket_level_access: true,
    public_access_prevention: 'enforced', force_destroy: true, default_event_based_hold: false, requester_pays: false, rpo: '',
    enable_object_retention: false, project_number: 123, self_link: 'https://www.googleapis.com/storage/v1/b/media-files',
    url: 'gs://media-files', time_created: 't', updated: 't', autoclass: [], cors: [], custom_placement_config: [], encryption: [],
    hierarchical_namespace: [], ip_filter: [], logging: [], retention_policy: [], website: [],
    soft_delete_policy: [{ retention_duration_seconds: 604800, effective_time: '2026-12-01T00:00:00Z' }],
    versioning: [{ enabled: state.versioning ?? false }],
    lifecycle_rule: state.rules ?? [ageRule(30)],
  };
}
export const condition = (fields: Record<string, unknown>) => [{
  age: 0, created_before: '', custom_time_before: '', days_since_custom_time: 0, days_since_noncurrent_time: 0, matches_prefix: [],
  matches_storage_class: [], matches_suffix: [], noncurrent_time_before: '', num_newer_versions: 0, send_age_if_zero: false,
  send_days_since_custom_time_if_zero: false, send_days_since_noncurrent_time_if_zero: false, send_num_newer_versions_if_zero: false,
  with_state: '', ...fields,
}];
export const ageRule = (days: number) => ({ action: [{ type: 'Delete', storage_class: '' }], condition: condition({ age: days }) });
export const versionsRule = (count: number) => ({ action: [{ type: 'Delete', storage_class: '' }], condition: condition({ num_newer_versions: count, with_state: 'ARCHIVED' }) });

export function change(address: string, type: string, index: unknown, name: string, actions: string[], before: unknown, after: unknown,
  extra: Record<string, unknown> = {}, top: Record<string, unknown> = {}): PlanResourceChange {
  return { address, mode: 'managed', type, name, index, ...top, change: { actions, before, after, after_unknown: {}, ...extra } } as PlanResourceChange;
}
export const SERVICE = 'google_cloud_run_v2_service.services["svc-1"]';
export const serviceChange = (before: unknown, after: unknown, extra: Record<string, unknown> = {}) =>
  change(SERVICE, 'google_cloud_run_v2_service', 'svc-1', 'services', ['update'], before, after, { after_unknown: serviceUnknown, ...extra });
