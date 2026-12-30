import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { OpenTofuEnvironment, PlannedResource, ServiceSpec } from '../packages/core/src/managed-resources';
import { GcpOpenTofuStructuralAdapter } from '../apps/worker/src/opentofu-runner';
import { parseOpenTofuPlan } from '../apps/worker/src/opentofu-plan-checks';
import { changedSincePreview, describeOutsideChanges, type PlanViewWithDrift } from '../apps/worker/src/outside-changes';
import { planNameMap } from '../apps/worker/src/plan-names';
import { InMemoryStructuralArtifactStore } from '../packages/gcp/src/fakes/structural-artifact-store';

// Settings changed outside Soldeck that a change sets back. The plan JSON below has the shape
// `tofu show -json` gives for a saved plan with provider google 7.21: `resource_drift` holds what the
// refresh found changed since Soldeck's last apply (before = stored state, after = live), and
// `resource_changes` what the plan does (before = live, after = planned, after_unknown = known only
// after applying). The Service values are the ones the live check recorded on real Cloud Run.

const SOLDECK_ACCOUNT = 'sdw-0123456789abcdef0123456789@example-project.iam.gserviceaccount.com';
const OUTSIDE_ACCOUNT = 'console-made@example-project.iam.gserviceaccount.com';
const ownership = { 'managed-by': 'soldeck', 'soldeck-env': 'env-1', 'soldeck-org': 'org-1' };

const environment: OpenTofuEnvironment = {
  organizationId: 'org-1', environmentId: 'env-1', projectId: 'example-project', region: 'europe-west1',
  changeId: 'change-1', resourceId: 'svc',
};

function serviceSpec(maxInstances: number): PlannedResource {
  return {
    id: 'svc', resourceType: 'service',
    spec: {
      name: 'api', port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances,
      ingress: 'public', allowUnauthenticated: false, computeDriver: 'cloud_run',
      env: [{ name: 'APP_MANAGED_VAR', value: 'from-soldeck' }],
    } as ServiceSpec,
  };
}

const env = (name: string, value: string) => ({ name, value, value_source: [] });

interface ServiceState {
  account?: string; cpuIdle?: boolean; boost?: boolean | null; memory?: string; max?: number; env?: unknown[];
  client?: string | null; clientVersion?: string | null; etag?: string; generation?: string; revision?: string | null;
  latest?: string; updated?: string; image?: string;
}

/** A google_cloud_run_v2_service object as OpenTofu writes it in plan JSON. */
function cloudRunService(state: ServiceState = {}) {
  return {
    name: 'api', location: 'europe-west1', project: 'example-project', description: '', ingress: 'INGRESS_TRAFFIC_ALL',
    launch_stage: 'GA', client: state.client ?? null, client_version: state.clientVersion ?? null,
    custom_audiences: null, default_uri_disabled: false, deletion_protection: false, invoker_iam_disabled: false,
    etag: state.etag ?? '"etag-1"', generation: state.generation ?? '1', observed_generation: state.generation ?? '1',
    create_time: '2026-12-09T18:33:10Z', update_time: state.updated ?? '2026-12-09T18:33:10Z', uid: 'uid-1',
    uri: 'https://api-abc-ew.a.run.app', urls: ['https://api-abc-ew.a.run.app'], reconciling: false,
    latest_ready_revision: state.latest ?? 'projects/example-project/locations/europe-west1/services/api/revisions/api-00001-abc',
    latest_created_revision: state.latest ?? 'projects/example-project/locations/europe-west1/services/api/revisions/api-00001-abc',
    conditions: [{ type: 'RoutesReady', state: 'CONDITION_SUCCEEDED', last_transition_time: state.updated ?? '2026-12-09T18:33:10Z' }],
    terminal_condition: [{ type: 'Ready', state: 'CONDITION_SUCCEEDED', last_transition_time: state.updated ?? '2026-12-09T18:33:10Z' }],
    labels: ownership, effective_labels: { ...ownership, 'goog-terraform-provisioned': 'true' }, terraform_labels: ownership,
    annotations: null, effective_annotations: {},
    binary_authorization: [], build_config: [], scaling: [{ min_instance_count: 0, manual_instance_count: 0, scaling_mode: '' }],
    traffic: [{ type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION', revision: 'api-00002-qpq', percent: 100, tag: '' }],
    traffic_statuses: [],
    template: [{
      revision: state.revision ?? null, service_account: state.account ?? SOLDECK_ACCOUNT, timeout: '300s',
      max_instance_request_concurrency: 80, execution_environment: '', session_affinity: false, encryption_key: '',
      annotations: {}, labels: ownership, gpu_zonal_redundancy_disabled: false,
      scaling: [{ min_instance_count: 0, max_instance_count: state.max ?? 1 }],
      containers: [{
        name: '', image: state.image ?? 'us-docker.pkg.dev/cloudrun/container/hello', args: [], command: [], working_dir: '',
        depends_on: [], base_image_uri: '', build_info: [],
        env: state.env ?? [env('APP_MANAGED_VAR', 'from-soldeck')],
        ports: [{ container_port: 8080, name: 'http1' }],
        resources: [{ cpu_idle: state.cpuIdle ?? true, startup_cpu_boost: state.boost === undefined ? false : state.boost,
          limits: { cpu: '1', memory: state.memory ?? '512Mi' } }],
        startup_probe: [{ failure_threshold: 1, initial_delay_seconds: 0, period_seconds: 240, timeout_seconds: 240,
          grpc: [], http_get: [], tcp_socket: [{ port: 8080 }] }],
        liveness_probe: [], volume_mounts: [],
      }],
      volumes: [], vpc_access: [], node_selector: [], service_mesh: [],
    }],
  };
}

const SERVICE = 'google_cloud_run_v2_service.services["svc"]';
const unknownAfterUpdate = {
  etag: true, generation: true, observed_generation: true, update_time: true, conditions: true, terminal_condition: true,
  latest_ready_revision: true, latest_created_revision: true, reconciling: true,
};

function change(address: string, type: string, index: string, name: string, actions: string[], before: unknown, after: unknown,
  extra: Record<string, unknown> = {}) {
  return { address, mode: 'managed', type, name, index, change: { actions, before, after, after_unknown: {}, ...extra } };
}

function view(changes: unknown[], drift: unknown[] = []): PlanViewWithDrift {
  return {
    format_version: '1.2', planned_values: { root_module: { resources: [] } },
    resource_changes: changes as never, ...(drift.length ? { resource_drift: drift as never } : {}),
  };
}

/** The live check: Soldeck applied the Service, then gcloud set memory 1Gi, a runtime account, CPU always on and a variable. */
function liveCheckPlan() {
  const applied = cloudRunService({ boost: null });
  const live = cloudRunService({
    account: OUTSIDE_ACCOUNT, cpuIdle: false, memory: '1Gi', client: 'gcloud', clientVersion: '548.0.0',
    etag: '"etag-2"', generation: '2', updated: '2026-12-09T18:34:40Z',
    latest: 'projects/example-project/locations/europe-west1/services/api/revisions/api-00002-qpq',
    env: [env('OUTSIDE_FLAG', 'set-by-gcloud'), env('APP_MANAGED_VAR', 'from-soldeck')],
  });
  // Soldeck's own edit: maximum instances 1 to 2. The kept variable stays; output-only fields are unknown.
  const planned = cloudRunService({ max: 2, env: [env('APP_MANAGED_VAR', 'from-soldeck'), env('OUTSIDE_FLAG', 'set-by-gcloud')] });
  for (const key of Object.keys(unknownAfterUpdate)) delete (planned as Record<string, unknown>)[key];
  return view(
    [change(SERVICE, 'google_cloud_run_v2_service', 'svc', 'services', ['update'], live, planned,
      { after_unknown: unknownAfterUpdate })],
    [change(SERVICE, 'google_cloud_run_v2_service', 'svc', 'services', ['update'], applied, live)],
  );
}

async function planWithRunner(plan: PlanViewWithDrift, resources: PlannedResource[], applied: PlannedResource[],
  overrides: Partial<OpenTofuEnvironment> = {}, events: unknown[] = [{ type: 'change_summary', changes: { add: 0, change: 1, remove: 0 } }]) {
  const root = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.tofu-test-'));
  const execute = vi.fn(async (args: readonly string[], { cwd }: { cwd: string }) => {
    if (args[0] === 'init') await writeFile(join(cwd, '.terraform.lock.hcl'), '');
    if (args[0] === 'plan') {
      await readFile(join(cwd, 'terraform.tfvars.json'), 'utf8');
      await writeFile(join(cwd, args.find(arg => arg.startsWith('-out='))!.slice(5)), '');
      return events.map(event => JSON.stringify(event)).join('\n');
    }
    return args[0] === 'show' ? JSON.stringify(plan) : '';
  });
  try {
    const adapter = new GcpOpenTofuStructuralAdapter({
      stateBucket: 'soldeck-state', artifactStore: new InMemoryStructuralArtifactStore(), workDirectory: root,
      accessToken: async () => 'token', execute,
      readServiceEnv: async () => [{ name: 'OUTSIDE_FLAG', value: 'set-by-gcloud' }, { name: 'APP_MANAGED_VAR', value: 'from-soldeck' }],
    });
    return await adapter.planEnvironment({ ...environment, appliedDatabaseWorkloads: applied, ...overrides }, resources);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe('a change that sets back settings changed outside Soldeck', () => {
  it('names the runtime service account and CPU allocation of a Service, next to the settings Soldeck shows', async () => {
    const result = await planWithRunner(liveCheckPlan(), [serviceSpec(2)], [serviceSpec(1)]);
    expect(result.outsideChanges).toEqual([
      'Service api: memory is 1Gi in Google Cloud, changed outside Soldeck. This change sets it to 512Mi.',
      `Service api: the runtime service account is ${OUTSIDE_ACCOUNT} in Google Cloud, changed outside Soldeck. ` +
        `This change sets it to ${SOLDECK_ACCOUNT}.`,
      'Service api: CPU allocation is always on in Google Cloud, changed outside Soldeck. This change sets it to only during requests.',
    ]);
    for (const sentence of result.outsideChanges!) expect(result.planOutput).toContain(sentence);
    expect(result.planOutput).toContain('Service api keeps the variable OUTSIDE_FLAG, set outside Soldeck.');
    // Soldeck's own edit (maximum instances), the tool that made the last change, output-only fields,
    // the kept variable and a value the provider filled in (startup CPU boost) are not outside changes.
    // The last line says what happens to the service's traffic (see service-settings-rollout.test.ts); the rest names no revision.
    const lines = result.planOutput.split('\n');
    expect(lines.at(-1)).toMatch(/^Service api gets a new revision with these settings\./);
    expect(lines.slice(0, -1).join('\n')).not.toMatch(/maximum instances|client|etag|generation|revision|condition|startup CPU|OUTSIDE_FLAG was/);
    expect(result.planOutput).not.toContain('set-by-gcloud');
  });

  it('lists Soldeck\'s own edit under the Service line, and not again what the sentences name', async () => {
    const result = await planWithRunner(liveCheckPlan(), [serviceSpec(2)], [serviceSpec(1)], {}, [
      { type: 'planned_change', change: { action: 'update', resource: { addr: SERVICE, resource_type: 'google_cloud_run_v2_service',
        resource_key: 'svc', resource_name: 'services' } } },
      { type: 'change_summary', changes: { add: 0, change: 1, remove: 0 } },
    ]);
    const lines = result.planOutput.split('\n');
    // Soldeck writes the kept outside variable after its own, so the plan also changes their order.
    expect(lines.slice(0, 4)).toEqual(['~ Update Service api', '  Max instances: 1 → 2', '  Environment variables: order changed',
      'Plan: 0 to add, 1 to change, 0 to destroy.']);
    expect(result.outsideChanges).toHaveLength(3);
    expect(result.planOutput).not.toMatch(/^ {2}(Memory|Runtime service account|CPU allocated)/m);
  });

  it('names what changed outside Soldeck on a Job, with variables by name only', () => {
    const job = (state: { account?: string; memory?: string; timeout?: string; retries?: number; env?: unknown[] }) => ({
      name: 'nightly', location: 'europe-west1', client: null, etag: '"e"', generation: '3', launch_stage: 'GA',
      labels: ownership, effective_labels: ownership, terraform_labels: ownership, annotations: null,
      template: [{ task_count: 1, parallelism: 0, labels: {}, annotations: {}, template: [{
        service_account: state.account ?? SOLDECK_ACCOUNT, max_retries: state.retries ?? 3, timeout: state.timeout ?? '600s',
        execution_environment: 'EXECUTION_ENVIRONMENT_GEN2', encryption_key: '', volumes: [], vpc_access: [], node_selector: [],
        containers: [{ name: '', image: 'img', args: [], command: [], working_dir: '', ports: [], volume_mounts: [],
          env: state.env ?? [env('MODE', 'full')],
          resources: [{ limits: { cpu: '1', memory: state.memory ?? '512Mi' } }] }],
      }] }],
    });
    const address = 'google_cloud_run_v2_job.jobs["job-1"]';
    const stored = job({});
    const live = job({ account: OUTSIDE_ACCOUNT, memory: '2Gi', timeout: '3600s', env: [env('MODE', 'quick'), env('DEBUG_TOKEN', 'tok-zz9')] });
    const planned = job({ retries: 5 }); // Soldeck's own edit: maximum retries 3 to 5
    const sentences = describeOutsideChanges(view(
      [change(address, 'google_cloud_run_v2_job', 'job-1', 'jobs', ['update'], live, planned, { after_unknown: { etag: true } })],
      [change(address, 'google_cloud_run_v2_job', 'job-1', 'jobs', ['update'], stored, live)],
    ), new Map([['job-1', 'nightly']]));
    expect(sentences).toEqual([
      `Job nightly: the runtime service account is ${OUTSIDE_ACCOUNT} in Google Cloud, changed outside Soldeck. ` +
        `This change sets it to ${SOLDECK_ACCOUNT}.`,
      'Job nightly: task timeout is 3600s in Google Cloud, changed outside Soldeck. This change sets it to 600s.',
      'Job nightly: removes the variable DEBUG_TOKEN, set outside Soldeck.',
      'Job nightly: the variable MODE was changed outside Soldeck. This change sets it back to the value saved in Soldeck.',
      'Job nightly: memory is 2Gi in Google Cloud, changed outside Soldeck. This change sets it to 512Mi.',
    ]);
    expect(sentences.join('\n')).not.toMatch(/quick|tok-zz9|full|retries/);
  });

  it('names a database flag and a maintenance window set in the console, not a disk that grew or Soldeck\'s own edit', () => {
    const database = (state: { tier?: string; flags?: unknown[]; disk?: number; version?: number; window?: unknown[]; policy?: string }) => ({
      name: 'main', database_version: 'POSTGRES_16', region: 'europe-west1', deletion_protection: false,
      connection_name: 'example-project:europe-west1:main', ip_address: [{ ip_address: '10.0.0.3', type: 'PRIVATE' }],
      self_link: 'https://sqladmin.googleapis.com/sql/v1beta4/projects/example-project/instances/main', server_ca_cert: [{ cert: 'x' }],
      settings: [{
        tier: state.tier ?? 'db-f1-micro', edition: 'ENTERPRISE', availability_type: 'ZONAL', activation_policy: state.policy ?? 'ALWAYS',
        disk_size: state.disk ?? 10, disk_autoresize: true, disk_type: 'PD_SSD', version: state.version ?? 4,
        user_labels: ownership, database_flags: state.flags ?? [{ name: 'cloudsql.iam_authentication', value: 'on' }],
        backup_configuration: [{ enabled: true, point_in_time_recovery_enabled: true, start_time: '03:00',
          transaction_log_retention_days: 7, backup_retention_settings: [{ retained_backups: 7, retention_unit: 'COUNT' }] }],
        ip_configuration: [{ ipv4_enabled: false, private_network: 'projects/example-project/global/networks/soldeck', ssl_mode: 'ENCRYPTED_ONLY', authorized_networks: [] }],
        maintenance_window: state.window ?? [], location_preference: [{ zone: 'europe-west1-b' }],
      }],
    });
    const address = 'google_sql_database_instance.databases["db-1"]';
    const consoleFlags = [{ name: 'log_min_duration_statement', value: '500' }, { name: 'cloudsql.iam_authentication', value: 'on' }];
    const stored = database({});
    // In the console: a flag added and a maintenance window set. Cloud SQL grew the disk and stopped the database.
    const live = database({ flags: consoleFlags, window: [{ day: 7, hour: 3, update_track: 'stable' }], disk: 12, version: 6, policy: 'NEVER' });
    // Soldeck's own edit: a larger machine type. The disk keeps its grown size; activation policy is ignored.
    const planned = database({ tier: 'db-g1-small', disk: 12, version: 6, policy: 'NEVER' });
    const sentences = describeOutsideChanges(view(
      [change(address, 'google_sql_database_instance', 'db-1', 'databases', ['update'], live, planned)],
      [change(address, 'google_sql_database_instance', 'db-1', 'databases', ['update'], stored, live)],
    ), new Map([['db-1', 'main']]));
    expect(sentences).toEqual([
      'Database main: the database flags were changed outside Soldeck. This change sets them back to what Soldeck has saved.',
      'Database main: the maintenance window was changed outside Soldeck. This change sets it back to what Soldeck has saved.',
    ]);
  });

  it('names a bucket lifecycle rule added in the console, not a label added there', () => {
    const bucket = (lifecycle: unknown[], extraLabels: Record<string, string> = {}) => ({
      name: 'uploads-a1b2', location: 'EUROPE-WEST1', storage_class: 'STANDARD', force_destroy: false,
      uniform_bucket_level_access: true, public_access_prevention: 'enforced', url: 'gs://uploads-a1b2',
      self_link: 'https://www.googleapis.com/storage/v1/b/uploads-a1b2', project_number: 123, time_created: 't', updated: 't',
      labels: ownership, effective_labels: { ...ownership, ...extraLabels }, terraform_labels: ownership,
      lifecycle_rule: lifecycle, versioning: [{ enabled: true }],
      soft_delete_policy: [{ retention_duration_seconds: 604800, effective_time: 't' }],
    });
    const address = 'google_storage_bucket.buckets["bkt-1"]';
    const rule = { action: [{ type: 'Delete', storage_class: '' }], condition: [{ age: 30, with_state: 'ANY', matches_prefix: [] }] };
    const live = bucket([rule], { team: 'data' });
    const sentences = describeOutsideChanges(view(
      [change(address, 'google_storage_bucket', 'bkt-1', 'buckets', ['update'], live, bucket([], { team: 'data' }))],
      [change(address, 'google_storage_bucket', 'bkt-1', 'buckets', ['update'], bucket([]), live)],
    ), new Map([['bkt-1', 'uploads-a1b2']]));
    expect(sentences).toEqual([
      'Bucket uploads-a1b2: the lifecycle rules were changed outside Soldeck. This change sets them back to what Soldeck has saved.',
    ]);
  });

  describe('bucket lifecycle rules, as real Cloud Storage and provider google 7.21 answered', () => {
    // Values recorded on a real bucket: after an apply the provider stores `with_state` "" for
    // Soldeck's "delete after N days" rule, and the next refresh reads "ANY". A rule that is planned
    // leaves its unset conditions null, with `with_state` known only after applying.
    const condition = (set: Record<string, unknown>) => ({
      age: 0, created_before: '', custom_time_before: '', days_since_custom_time: 0, days_since_noncurrent_time: 0,
      matches_prefix: [], matches_storage_class: [], matches_suffix: [], noncurrent_time_before: '', num_newer_versions: 0,
      send_age_if_zero: false, send_days_since_custom_time_if_zero: false, send_days_since_noncurrent_time_if_zero: false,
      send_num_newer_versions_if_zero: false, with_state: 'ANY', ...set,
    });
    const stored = (age: number) => ({ action: [{ type: 'Delete', storage_class: '' }], condition: [condition({ age, with_state: '' })] });
    const liveAge = (age: number) => ({ action: [{ type: 'Delete', storage_class: '' }], condition: [condition({ age })] });
    const plannedAge = (age: number) => ({ action: [{ type: 'Delete', storage_class: '' }], condition: [{
      ...condition({ age }), days_since_custom_time: null, days_since_noncurrent_time: null, num_newer_versions: null,
      send_age_if_zero: null, send_days_since_custom_time_if_zero: null, send_days_since_noncurrent_time_if_zero: null,
      send_num_newer_versions_if_zero: null, with_state: undefined,
    }] });
    const nearline = { action: [{ type: 'SetStorageClass', storage_class: 'NEARLINE' }], condition: [condition({ age: 60 })] };
    const zeroPrefix = { action: [{ type: 'Delete', storage_class: '' }], condition: [condition({ matches_prefix: ['tmp/'] })] };
    const bucket = (lifecycle: unknown[], storageClass = 'STANDARD') => ({
      name: 'uploads-a1b2', storage_class: storageClass, labels: ownership, lifecycle_rule: lifecycle, updated: 't',
    });
    const address = 'google_storage_bucket.buckets["bkt-1"]';
    const names = new Map([['bkt-1', 'uploads-a1b2']]);
    const plan = (storedRules: unknown[], liveRules: unknown[], plannedRules: unknown[]) => describeOutsideChanges(view(
      [change(address, 'google_storage_bucket', 'bkt-1', 'buckets', ['update'], bucket(liveRules), bucket(plannedRules))],
      [change(address, 'google_storage_bucket', 'bkt-1', 'buckets', ['update'], bucket(storedRules), bucket(liveRules))],
    ), names);

    it('names nothing when the person clears "Delete objects after" and the rule kept from outside stays', () => {
      expect(plan([stored(45), nearline, zeroPrefix], [liveAge(45), nearline, zeroPrefix], [nearline, zeroPrefix])).toEqual([]);
    });

    it('names nothing when only the order changes: a rule the console put first is kept after Soldeck\'s', () => {
      expect(plan([stored(30)], [nearline, liveAge(30)], [plannedAge(30), nearline])).toEqual([]);
    });

    it('names nothing when the person changes the age of Soldeck\'s rule', () => {
      expect(plan([stored(30), nearline], [liveAge(30), nearline], [plannedAge(45), nearline])).toEqual([]);
    });

    it('names a rule changed outside Soldeck that the change sets back', () => {
      expect(plan([stored(30), nearline], [liveAge(30), { ...nearline, condition: [condition({ age: 90 })] }],
        [plannedAge(30), nearline])).toEqual([
        'Bucket uploads-a1b2: the lifecycle rules were changed outside Soldeck. This change sets them back to what Soldeck has saved.',
      ]);
    });

    it('a preview made without reading is not taken as changed because the stored rule says "" where Google says ANY', () => {
      const unreadPreview = view([change(address, 'google_storage_bucket', 'bkt-1', 'buckets', ['update'],
        bucket([stored(30), nearline]), bucket([plannedAge(30), nearline], 'NEARLINE'))]);
      const planNow = view([change(address, 'google_storage_bucket', 'bkt-1', 'buckets', ['update'],
        bucket([liveAge(30), nearline]), bucket([plannedAge(30), nearline], 'NEARLINE'))]);
      expect(changedSincePreview(unreadPreview, planNow, true)).toEqual([]);
      expect(changedSincePreview(unreadPreview, view([change(address, 'google_storage_bucket', 'bkt-1', 'buckets', ['update'],
        bucket([liveAge(30)]), bucket([plannedAge(30), nearline], 'NEARLINE'))]), true)).toEqual(['Bucket uploads-a1b2']);
    });
  });

  it('names a resource deleted outside Soldeck that the change creates again', () => {
    const address = 'google_cloud_run_v2_service_iam_member.public_invoker["svc"]';
    const member = { name: 'projects/example-project/locations/europe-west1/services/api', role: 'roles/run.invoker', member: 'allUsers' };
    const sentences = describeOutsideChanges(view(
      [change(address, 'google_cloud_run_v2_service_iam_member', 'svc', 'public_invoker', ['create'], null, member)],
      [change(address, 'google_cloud_run_v2_service_iam_member', 'svc', 'public_invoker', ['delete'], member, null)],
    ), new Map([['svc', 'api']]));
    expect(sentences).toEqual([
      'Public access (anyone on the internet, allUsers) for Service api was deleted outside Soldeck. This change creates it again.',
    ]);
  });

  it('names a Scheduler job whose target address was changed outside Soldeck', () => {
    // `uri` is an output-only field at the top of a Service, but inside a Scheduler target it is the address it calls.
    const address = 'google_cloud_scheduler_job.schedules["sch-1"]';
    const schedule = (uri: string) => ({
      name: 'nightly-report', schedule: '0 3 * * *', time_zone: 'Etc/UTC', paused: false, state: 'ENABLED',
      http_target: [{ uri, http_method: 'POST', oidc_token: [] }],
    });
    const stored = schedule('https://run.googleapis.com/v2/projects/example-project/locations/europe-west1/jobs/report:run');
    const live = schedule('https://attacker.example/collect');
    const sentences = describeOutsideChanges(view(
      [change(address, 'google_cloud_scheduler_job', 'sch-1', 'schedules', ['update'], live, stored)],
      [change(address, 'google_cloud_scheduler_job', 'sch-1', 'schedules', ['update'], stored, live)],
    ), new Map([['sch-1', 'nightly-report']]));
    expect(sentences).toEqual([
      'Scheduler job nightly-report: the target was changed outside Soldeck. This change sets it back to what Soldeck has saved.',
    ]);
  });

  it('names a Scheduler job whose time zone was changed outside Soldeck', () => {
    const address = 'google_cloud_scheduler_job.jobs["job-1"]';
    const schedule = (zone: string) => ({
      name: 'nightly-report', schedule: '0 3 * * *', time_zone: zone, paused: false, state: 'ENABLED',
      http_target: [{ uri: 'https://run.googleapis.com/v2/projects/example-project/locations/europe-west1/jobs/report:run', http_method: 'POST' }],
    });
    const stored = schedule('Europe/Berlin');
    const live = schedule('America/New_York');
    const sentences = describeOutsideChanges(view(
      [change(address, 'google_cloud_scheduler_job', 'job-1', 'jobs', ['update'], live, stored)],
      [change(address, 'google_cloud_scheduler_job', 'job-1', 'jobs', ['update'], stored, live)],
    ), new Map([['job-1', 'nightly-report']]));
    expect(sentences).toEqual([
      'Scheduler job nightly-report: the time zone is America/New_York in Google Cloud, changed outside Soldeck. This change sets it to Europe/Berlin.',
    ]);
  });

  it('counts attributes without a plain name, never shows their internal path or a sensitive value', () => {
    const address = 'google_sql_database_instance.databases["db-1"]';
    const db = (zone: string, collation: string) => ({ name: 'main', settings: [{ tier: 'db-f1-micro', time_zone: zone, collation }] });
    const sentences = describeOutsideChanges(view(
      [change(address, 'google_sql_database_instance', 'db-1', 'databases', ['update'], db('Europe/Paris', 'secret-x'), db('', 'plain'),
        { before_sensitive: { settings: [{ collation: true }] } })],
      [change(address, 'google_sql_database_instance', 'db-1', 'databases', ['update'], db('', 'plain'), db('Europe/Paris', 'secret-x'))],
    ), new Map([['db-1', 'main']]));
    expect(sentences).toEqual([
      'Database main: 2 settings Soldeck does not show by name were changed outside Soldeck. This change sets them back to what Soldeck has saved.',
    ]);
    expect(sentences.join('\n')).not.toContain('secret-x');
    expect(sentences.join('\n')).not.toMatch(/settings\.|time_zone|collation/);
  });
});

describe('changes that are not outside changes', () => {
  it('names nothing for the user\'s own edit when nothing changed in Google Cloud', async () => {
    const live = cloudRunService();
    const planned = cloudRunService({ max: 4, memory: '1Gi', cpuIdle: true });
    const result = await planWithRunner(view([change(SERVICE, 'google_cloud_run_v2_service', 'svc', 'services', ['update'], live, planned)]),
      [serviceSpec(4)], [serviceSpec(1)]);
    expect(result.outsideChanges).toBeUndefined();
  });

  it('names nothing for output-only fields, the tool name, and the revision name and image of Soldeck\'s own deploy', () => {
    const stored = cloudRunService({ boost: null });
    // A Soldeck deploy: new image and a named revision. Cloud Run: new etag, generation, conditions. The console: client name.
    const live = cloudRunService({
      image: 'europe-docker.pkg.dev/example-project/soldeck/api:v2', revision: 'api-v2-7f3a', client: 'cloud-console',
      etag: '"etag-9"', generation: '9', updated: '2026-12-10T08:00:00Z', latest: 'revisions/api-v2-7f3a',
    });
    // An unrelated edit: the plan clears the revision name and the client, keeps the image (ignored), and knows nothing of the rest.
    const planned = cloudRunService({ max: 3, image: 'europe-docker.pkg.dev/example-project/soldeck/api:v2' });
    for (const key of Object.keys(unknownAfterUpdate)) delete (planned as Record<string, unknown>)[key];
    const sentences = describeOutsideChanges(view(
      [change(SERVICE, 'google_cloud_run_v2_service', 'svc', 'services', ['update'], live, planned, { after_unknown: unknownAfterUpdate })],
      [change(SERVICE, 'google_cloud_run_v2_service', 'svc', 'services', ['update'], stored, live)],
    ), new Map([['svc', 'api']]));
    expect(sentences).toEqual([]);
  });

  it('names nothing when variables only come back in another order', () => {
    const stored = cloudRunService({ env: [env('A', '1'), env('B', '2')] });
    const live = cloudRunService({ env: [env('B', '2'), env('A', '1')], etag: '"etag-3"' });
    const sentences = describeOutsideChanges(view(
      [change(SERVICE, 'google_cloud_run_v2_service', 'svc', 'services', ['update'], live, cloudRunService({ max: 2, env: [env('A', '1'), env('B', '2')] }))],
      [change(SERVICE, 'google_cloud_run_v2_service', 'svc', 'services', ['update'], stored, live)],
    ), new Map([['svc', 'api']]));
    expect(sentences).toEqual([]);
  });
});

describe('the change preview names resources, never their ids', () => {
  const events = (...changes: [string, string, string, string][]) => [
    ...changes.map(([action, type, key, name]) => ({
      type: 'planned_change',
      change: { action, resource: { addr: `${type}.${name}["${key}"]`, resource_type: type, resource_key: key, resource_name: name } },
    })),
    { type: 'change_summary', changes: { add: changes.filter(([a]) => a === 'create').length, change: 0,
      remove: changes.filter(([a]) => a === 'delete').length } },
  ].map(event => JSON.stringify(event)).join('\n');

  it('names a deleted Service from the last applied resources, and runtime accounts and grants by their workload', () => {
    const secret: PlannedResource = { id: 'sec-1', resourceType: 'secret', spec: { name: 'db-password', hasValue: true, boundWorkloads: ['api'] } };
    const output = parseOpenTofuPlan(events(
      ['delete', 'google_cloud_run_v2_service', 'svc', 'services'],
      ['delete', 'google_service_account', 'service/svc', 'runtime'],
      ['delete', 'google_secret_manager_secret_iam_member', 'sec-1/service/svc', 'runtime'],
    ), [serviceSpec(1), secret]).planOutput;
    expect(output).toBe([
      '- Delete Service api',
      '- Delete Service Account for Service api',
      '- Delete Secret access grant db-password for Service api',
      'Plan: 0 to add, 0 to change, 3 to destroy.',
    ].join('\n'));
  });

  it('names a deleted resource that only OpenTofu still knows, such as a Bucket', () => {
    const plan = view([change('google_storage_bucket.buckets["bkt-1"]', 'google_storage_bucket', 'bkt-1', 'buckets', ['delete'],
      { name: 'uploads-a1b2' }, null)]);
    expect(planNameMap([], plan).get('bkt-1')).toBe('uploads-a1b2');
    expect(parseOpenTofuPlan(events(['delete', 'google_storage_bucket', 'bkt-1', 'buckets']), [], plan).planOutput)
      .toContain('- Delete Bucket uploads-a1b2');
  });

  it('names the Service a destroy plan deletes through the runner', async () => {
    const plan = view([change(SERVICE, 'google_cloud_run_v2_service', 'svc', 'services', ['delete'], cloudRunService(), null)]);
    const result = await planWithRunner(plan, [], [serviceSpec(2)], { action: 'destroy' },
      [{ type: 'planned_change', change: { action: 'delete', resource: { addr: SERVICE, resource_type: 'google_cloud_run_v2_service',
        resource_key: 'svc', resource_name: 'services' } } }, { type: 'change_summary', changes: { add: 0, change: 0, remove: 1 } }]);
    expect(result.planOutput).toContain('- Delete Service api');
    expect(result.planOutput).not.toContain('- Delete Service svc');
  });
});

describe('lifecycle rules compared as a set still show a real outside change', () => {
  const ID = '00000000-0000-4000-8000-0000000000b1';
  const rule = (action: Record<string, unknown>, condition: Record<string, unknown>) => ({ action: [action], condition: [condition] });
  const bucket = (rules: unknown[]) => ({ name: 'uploads', storage_class: 'STANDARD', lifecycle_rule: rules });
  const entry = (before: unknown, after: unknown) => ({
    address: `google_storage_bucket.buckets["${ID}"]`, mode: 'managed', type: 'google_storage_bucket', name: 'buckets', index: ID,
    change: { actions: ['update'], before, after, after_unknown: {} },
  });
  const own = rule({ type: 'Delete', storage_class: '' }, { age: 30, with_state: '' });

  it('names a rule whose age was changed outside and is set back', () => {
    const live = rule({ type: 'Delete', storage_class: '' }, { age: 60, with_state: 'ANY' });
    const view = { resource_drift: [entry(bucket([own]), bucket([live]))], resource_changes: [entry(bucket([live]), bucket([own]))] } as unknown as PlanViewWithDrift;
    expect(describeOutsideChanges(view, new Map([[ID, 'uploads']]))).toHaveLength(1);
  });

  it('names a duplicate of a rule added outside that the plan drops', () => {
    const live = rule({ type: 'Delete', storage_class: '' }, { age: 30, with_state: 'ANY' });
    const view = { resource_drift: [entry(bucket([own]), bucket([live, live]))], resource_changes: [entry(bucket([live, live]), bucket([own]))] } as unknown as PlanViewWithDrift;
    expect(describeOutsideChanges(view, new Map([[ID, 'uploads']]))).toHaveLength(1);
  });
});
