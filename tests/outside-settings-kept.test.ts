import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { BucketSpec, DatabaseSpec, JobSpec, OpenTofuEnvironment, PlannedResource, ServiceSpec } from '../packages/core/src/index';
import { environmentBackendStateKey } from '../packages/core/src/index';
import { GcpOpenTofuStructuralAdapter } from '../apps/worker/src/opentofu-runner';
import { buildOpenTofuVariables } from '../apps/worker/src/opentofu-variables';
import {
  bucketsNeedingLiveRules, describeKeptSettings, dropUnsafeKeptRules, keepOutsideSettings, resolveKeptRuleZeros, sendsNoCondition,
  storedServiceEnv,
} from '../apps/worker/src/outside-settings';
import { describeServiceChanges, keepOutsideServiceEnv } from '../apps/worker/src/service-env';
import { statePrefix } from '../packages/gcp/src/structural-plan-bundle';
import { describeOutsideChanges, type PlanViewWithDrift } from '../apps/worker/src/outside-changes';
import { InMemoryStructuralArtifactStore } from '../packages/gcp/src/fakes/structural-artifact-store';

// Settings someone made outside Soldeck (Cloud Console, gcloud) on a Job, a Database or a Bucket are
// kept by Soldeck's next apply, the way a Service keeps its variables set outside Soldeck. The plan
// JSON below has the shape `tofu show -json` gives for a saved plan with provider google 7.21:
// `resource_changes[].change.before` is the live resource as OpenTofu refreshed it from Google Cloud,
// `after` what the module would set. Job variables, database flags and lifecycle rules are written as
// the provider writes them in its state (env and database_flags are sets of blocks; lifecycle_rule is
// a list of rules, each with one action and one condition block, every condition field present).

const environment: OpenTofuEnvironment = {
  organizationId: 'org-1', environmentId: 'env-1', projectId: 'example-project', region: 'europe-west1',
  changeId: 'change-1', resourceId: 'job-1',
};

const ownership = { 'managed-by': 'soldeck', 'soldeck-env': 'env-1', 'soldeck-org': 'org-1' };

function jobResource(spec: Partial<JobSpec> = {}): PlannedResource {
  return {
    id: 'job-1', resourceType: 'job',
    spec: { name: 'nightly', computeDriver: 'cloud_run', command: [], args: [], cpuPreset: '1', memoryPreset: '512Mi',
      env: [{ name: 'MODE', value: 'full' }], ...spec } as JobSpec,
  };
}

function databaseResource(spec: Partial<DatabaseSpec> = {}): PlannedResource {
  return {
    id: 'db-1', resourceType: 'database',
    spec: { name: 'main', postgresVersion: 'POSTGRES_16', tierPreset: 'small', storageGb: 10, privateNetworking: true,
      boundWorkloads: [], databaseFlags: { work_mem: '4096' }, maxConnections: 100, ...spec } as DatabaseSpec,
  };
}

function bucketResource(spec: Partial<BucketSpec> = {}): PlannedResource {
  return {
    id: 'bkt-1', resourceType: 'bucket',
    spec: { name: 'uploads-a1b2', storageClass: 'STANDARD', boundWorkloads: [], versioning: true,
      lifecycle: { deleteAfterDays: 30 }, ...spec } as BucketSpec,
  };
}

const secretResource: PlannedResource = {
  id: 'sec-1', resourceType: 'secret', spec: { name: 'db-password', hasValue: true, version: '1', boundWorkloads: ['nightly'] },
};

const plain = (name: string, value: string) => ({ name, value, value_source: [] });
const fromSecret = (name: string, secret: string, version: string) =>
  ({ name, value: '', value_source: [{ secret_key_ref: [{ secret, version }] }] });

/** A google_cloud_run_v2_job object as OpenTofu writes it in plan JSON. */
function cloudRunJob(env: unknown[], retries = 3) {
  return {
    name: 'nightly', location: 'europe-west1', etag: '"e"', generation: '3', labels: ownership, annotations: null,
    template: [{ task_count: 1, parallelism: 0, labels: ownership, annotations: {}, template: [{
      service_account: 'sdw-1@example-project.iam.gserviceaccount.com', max_retries: retries, timeout: '600s',
      containers: [{ name: '', image: 'img', args: [], command: [], env, resources: [{ limits: { cpu: '1', memory: '512Mi' } }] }],
      volumes: [], vpc_access: [],
    }] }],
  };
}

/** A google_sql_database_instance object as OpenTofu writes it in plan JSON. */
function sqlInstance(name: string, flags: Record<string, string>, tier = 'db-custom-1-3840') {
  return {
    name, database_version: 'POSTGRES_16', region: 'europe-west1', deletion_protection: false,
    settings: [{ tier, edition: 'ENTERPRISE', activation_policy: 'ALWAYS', disk_size: 10, user_labels: ownership,
      database_flags: Object.entries(flags).map(([flag, value]) => ({ name: flag, value })) }],
  };
}

const condition = (set: Record<string, unknown>) => ({
  age: 0, created_before: '', custom_time_before: '', days_since_custom_time: 0, days_since_noncurrent_time: 0,
  matches_prefix: [], matches_storage_class: [], matches_suffix: [], noncurrent_time_before: '', num_newer_versions: 0,
  send_age_if_zero: false, send_days_since_custom_time_if_zero: false, send_days_since_noncurrent_time_if_zero: false,
  send_num_newer_versions_if_zero: false, with_state: 'ANY', ...set,
});
const rule = (type: string, set: Record<string, unknown>, storageClass = '') =>
  ({ action: [{ type, storage_class: storageClass }], condition: [condition(set)] });
/** Soldeck's own rules (the module's two kinds), and rules added in the console. */
const deleteAfter = (days: number) => rule('Delete', { age: days });
const keepNoncurrent = (count: number) => rule('Delete', { num_newer_versions: count, with_state: 'ARCHIVED' });
const toNearline = rule('SetStorageClass', { age: 7, matches_prefix: ['logs/'], with_state: 'LIVE' }, 'NEARLINE');
const deleteTmp = rule('Delete', { age: 1, matches_prefix: ['tmp/'] });

function cloudStorageBucket(lifecycle: unknown[], storageClass = 'STANDARD') {
  return {
    name: 'uploads-a1b2', location: 'EUROPE-WEST1', storage_class: storageClass, uniform_bucket_level_access: true,
    public_access_prevention: 'enforced', labels: ownership, versioning: [{ enabled: true }], lifecycle_rule: lifecycle,
  };
}

const JOB = 'google_cloud_run_v2_job.jobs["job-1"]';
const DB = 'google_sql_database_instance.databases["db-1"]';
const REPLICA = 'google_sql_database_instance.read_replicas["db-1/main-read"]';
const BUCKET = 'google_storage_bucket.buckets["bkt-1"]';

function change(address: string, type: string, index: string, name: string, before: unknown, after: unknown, actions = ['update']) {
  return { address, mode: 'managed', type, name, index, change: { actions, before, after, after_unknown: {} } };
}

function view(changes: unknown[], drift: unknown[] = []): PlanViewWithDrift {
  // Planned values: each Cloud SQL instance the plan keeps (the runner checks their disk sizes).
  const resources = (changes as ReturnType<typeof change>[])
    .filter(item => item.type === 'google_sql_database_instance' && item.change.after)
    .map(item => ({ address: item.address, mode: 'managed', type: item.type, name: item.name, index: item.index, values: item.change.after }));
  return {
    format_version: '1.2', planned_values: { root_module: { resources } } as never,
    resource_changes: changes as never, ...(drift.length ? { resource_drift: drift as never } : {}),
  };
}

describe('settings set outside Soldeck are kept for Jobs, Databases and Buckets', () => {
  it('keeps a Job variable set outside Soldeck, by name and exactly as Cloud Run has it, value or secret', () => {
    const live = cloudRunJob([plain('MODE', 'full'), plain('DEBUG', '1'), fromSecret('API_KEY', 'console-key', '2'),
      fromSecret('DB_PASSWORD', 'db-password', '1')]);
    const kept = keepOutsideSettings(view([change(JOB, 'google_cloud_run_v2_job', 'job-1', 'jobs', live, cloudRunJob([plain('MODE', 'full')], 5))]),
      [jobResource({ maxRetries: 5 }), secretResource], [jobResource(), secretResource]);
    expect(kept?.[0].spec).toMatchObject({ keptEnv: [{ name: 'DEBUG', value: '1' }, { name: 'API_KEY', secret: 'console-key', version: '2' }] });
    // Soldeck's plain variable and the variable of the Secret Soldeck binds to the Job are Soldeck's.
    expect(JSON.stringify(kept?.[0].spec)).not.toMatch(/"MODE"[^]*"MODE"|DB_PASSWORD/);
    expect(buildOpenTofuVariables(environment, kept!).jobs['job-1']).toMatchObject({
      env: [{ name: 'MODE', value: 'full' }],
      kept_env: [{ name: 'DEBUG', value: '1' }, { name: 'API_KEY', secret: 'console-key', version: '2' }],
    });
    expect(describeKeptSettings(kept!)).toEqual([
      'Job nightly keeps the variables DEBUG, API_KEY, set outside Soldeck. Soldeck changes only the variables listed in Soldeck.',
    ]);
  });

  it('keeps a database flag set outside Soldeck, on the primary and on a read replica, never one Soldeck sets or set', () => {
    const resource = databaseResource({ readReplicas: [{ name: 'main-read', tierPreset: 'small', storageGb: 10 }], tierPreset: 'medium' });
    // At the last apply Soldeck also set slow query logging; this change turns it off, so it is removed, not kept.
    const applied = databaseResource({ logMinDurationMs: 500, readReplicas: [{ name: 'main-read', tierPreset: 'small', storageGb: 10 }] });
    const liveFlags = { work_mem: '8192', max_connections: '100', log_min_duration_statement: '500', temp_file_limit: '1048576' };
    const plan = view([
      change(DB, 'google_sql_database_instance', 'db-1', 'databases', sqlInstance('main', liveFlags),
        sqlInstance('main', { work_mem: '4096', max_connections: '100' }, 'db-custom-2-7680')),
      change(REPLICA, 'google_sql_database_instance', 'db-1/main-read', 'read_replicas',
        sqlInstance('main-read', { work_mem: '4096', max_connections: '100', log_lock_waits: 'on' }),
        sqlInstance('main-read', { work_mem: '4096', max_connections: '100' })),
    ]);
    const kept = keepOutsideSettings(plan, [resource], [applied]);
    expect(kept?.[0].spec).toMatchObject({ keptFlags: { temp_file_limit: '1048576' }, keptReplicaFlags: { 'main-read': { log_lock_waits: 'on' } } });
    const variables = buildOpenTofuVariables(environment, kept!).databases['db-1'];
    expect(variables).toMatchObject({
      database_flags: { work_mem: '4096' }, kept_flags: { temp_file_limit: '1048576' },
      replica_kept_flags: { 'main-read': { log_lock_waits: 'on' } },
    });
    expect(describeKeptSettings(kept!)).toEqual([
      'Database main keeps the database flag temp_file_limit, set outside Soldeck. Soldeck changes only the flags it sets.',
      'Database read replica main-read keeps the database flag log_lock_waits, set outside Soldeck. Soldeck changes only the flags it sets.',
    ]);
  });

  it('keeps a lifecycle rule added outside Soldeck, unless it is a kind Soldeck sets now or set at its last apply', () => {
    // Soldeck set "delete after 30 days" and still does; "keep 3 noncurrent versions" it set at the last apply and drops now.
    const plan = view([change(BUCKET, 'google_storage_bucket', 'bkt-1', 'buckets',
      cloudStorageBucket([deleteAfter(45), keepNoncurrent(3), toNearline, deleteTmp]), cloudStorageBucket([deleteAfter(30)], 'NEARLINE'))]);
    const kept = keepOutsideSettings(plan, [bucketResource({ storageClass: 'NEARLINE' })],
      [bucketResource({ lifecycle: { deleteAfterDays: 30, noncurrentVersionsToKeep: 3 } })]);
    expect(buildOpenTofuVariables(environment, kept!).buckets['bkt-1']).toMatchObject({
      lifecycle_delete_after_days: 30,
      kept_lifecycle_rules: [
        { action: { type: 'SetStorageClass', storage_class: 'NEARLINE' },
          condition: { age: 7, matches_prefix: ['logs/'], with_state: 'LIVE', send_age_if_zero: false } },
        { action: { type: 'Delete' }, condition: { age: 1, matches_prefix: ['tmp/'], with_state: 'ANY' } },
      ],
    });
    expect(describeKeptSettings(kept!)).toEqual([
      'Bucket uploads-a1b2 keeps 2 lifecycle rules added outside Soldeck. Soldeck changes only the lifecycle rules it sets ' +
        '(delete objects after a number of days, keep a number of noncurrent versions).',
    ]);
  });

  it('a rule of a kind Soldeck never set is kept until it is set in Soldeck; then Soldeck\'s rule replaces it', () => {
    const live = cloudStorageBucket([deleteAfter(90)]);
    const unmanaged = keepOutsideSettings(view([change(BUCKET, 'google_storage_bucket', 'bkt-1', 'buckets', live, cloudStorageBucket([], 'NEARLINE'))]),
      [bucketResource({ lifecycle: undefined, storageClass: 'NEARLINE' })], [bucketResource({ lifecycle: undefined })]);
    expect((unmanaged?.[0].spec as { keptLifecycleRules?: unknown[] }).keptLifecycleRules).toHaveLength(1);
    const takenOver = keepOutsideSettings(view([change(BUCKET, 'google_storage_bucket', 'bkt-1', 'buckets', live, cloudStorageBucket([deleteAfter(30)]))]),
      [bucketResource()], [bucketResource({ lifecycle: undefined })]);
    expect(takenOver).toBeNull();
  });

  it('a variable or flag listed in Soldeck is Soldeck\'s: the plan sets it, nothing is kept', () => {
    const job = keepOutsideSettings(view([change(JOB, 'google_cloud_run_v2_job', 'job-1', 'jobs',
      cloudRunJob([plain('MODE', 'quick'), plain('DEBUG', '1')]), cloudRunJob([plain('MODE', 'full'), plain('DEBUG', '0')]))]),
    [jobResource({ env: [{ name: 'MODE', value: 'full' }, { name: 'DEBUG', value: '0' }] })], [jobResource()]);
    expect(job).toBeNull();
    const database = keepOutsideSettings(view([change(DB, 'google_sql_database_instance', 'db-1', 'databases',
      sqlInstance('main', { work_mem: '8192', max_connections: '100' }), sqlInstance('main', { work_mem: '4096', max_connections: '100' }))]),
    [databaseResource()], [databaseResource()]);
    expect(database).toBeNull();
  });

  it('nothing is kept, and nothing planned again, when the plan changes none of these resources', () => {
    const job = cloudRunJob([plain('MODE', 'full'), plain('DEBUG', '1')]);
    expect(keepOutsideSettings(view([change(JOB, 'google_cloud_run_v2_job', 'job-1', 'jobs', job, job, ['no-op'])]),
      [jobResource()], [jobResource()])).toBeNull();
  });
});

describe('planning with the real runner', () => {
  /**
   * Plans with the real runner. `shows` answers each `tofu show -json <plan>` in turn (the last one
   * again after that). `stored` is OpenTofu's state file in the records (what Soldeck's last apply
   * stored), by address; the runner reads it itself, without asking Google Cloud.
   */
  async function planWith(shows: PlanViewWithDrift[], resources: PlannedResource[], applied: PlannedResource[],
    { stored, adapter: adapterOptions, ...overrides }: Partial<OpenTofuEnvironment> & {
      stored?: Record<string, unknown>; adapter?: Partial<ConstructorParameters<typeof GcpOpenTofuStructuralAdapter>[0]>;
    } = {}) {
    const root = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.tofu-test-'));
    const tfvars: Record<string, Record<string, Record<string, unknown>>>[] = [];
    let shown = 0;
    const execute = vi.fn(async (args: readonly string[], { cwd }: { cwd: string }) => {
      if (args[0] === 'init') await writeFile(join(cwd, '.terraform.lock.hcl'), '');
      if (args[0] === 'plan') {
        tfvars.push(JSON.parse(await readFile(join(cwd, 'terraform.tfvars.json'), 'utf8')));
        await writeFile(join(cwd, args.find(arg => arg.startsWith('-out='))!.slice(5)), '');
        return JSON.stringify({ type: 'change_summary', changes: { add: 0, change: 1, remove: 0 } });
      }
      if (args[0] === 'show') return JSON.stringify(shows[Math.min(shown++, shows.length - 1)]);
      return '';
    });
    const store = new InMemoryStructuralArtifactStore();
    const target = { ...environment, appliedDatabaseWorkloads: applied, ...overrides };
    if (stored) {
      // The state file as OpenTofu writes it: each resource with its instances' attributes.
      const resourcesInState = Object.entries(stored).map(([address, attributes]) => {
        const [, type, name, key] = /^([^.]+)\.([^[]+)\["(.+)"\]$/.exec(address)!;
        return { mode: 'managed', type, name, provider: 'provider["registry.opentofu.org/hashicorp/google"]',
          instances: [{ index_key: key, schema_version: 0, attributes }] };
      });
      await store.putImmutable(environmentBackendStateKey(statePrefix(target)),
        Buffer.from(JSON.stringify({ version: 4, terraform_version: '1.10.0', lineage: 'lineage-1', serial: 7, resources: resourcesInState })));
    }
    try {
      const adapter = new GcpOpenTofuStructuralAdapter({
        stateBucket: 'soldeck-state', artifactStore: store, workDirectory: root,
        planDirectory: join(root, 'plans'), accessToken: async () => 'token', execute, ...adapterOptions,
      });
      const result = await adapter.planEnvironment(target, resources);
      return { result, tfvars };
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
  /** First plan: the module would remove what was set outside Soldeck. Second plan: it keeps it. */
  const planTwice = (first: PlanViewWithDrift, second: PlanViewWithDrift, resources: PlannedResource[], applied: PlannedResource[]) =>
    planWith([first, second], resources, applied);

  it('plans again with the settings kept, names them, and names no outside change for them', async () => {
    const storedJob = cloudRunJob([plain('MODE', 'full')]);
    const liveJob = cloudRunJob([plain('MODE', 'full'), plain('DEBUG', '1')]);
    const storedDb = sqlInstance('main', { work_mem: '4096', max_connections: '100' });
    const liveDb = sqlInstance('main', { work_mem: '4096', max_connections: '100', temp_file_limit: '1048576' });
    const storedBucket = cloudStorageBucket([deleteAfter(30)]);
    const liveBucket = cloudStorageBucket([deleteAfter(30), toNearline]);
    const drift = [
      change(JOB, 'google_cloud_run_v2_job', 'job-1', 'jobs', storedJob, liveJob),
      change(DB, 'google_sql_database_instance', 'db-1', 'databases', storedDb, liveDb),
      change(BUCKET, 'google_storage_bucket', 'bkt-1', 'buckets', storedBucket, liveBucket),
    ];
    // The user's own edit in Soldeck: maximum retries, the machine type, the storage class.
    const first = view([
      change(JOB, 'google_cloud_run_v2_job', 'job-1', 'jobs', liveJob, cloudRunJob([plain('MODE', 'full')], 5)),
      change(DB, 'google_sql_database_instance', 'db-1', 'databases', liveDb,
        sqlInstance('main', { work_mem: '4096', max_connections: '100' }, 'db-custom-2-7680')),
      change(BUCKET, 'google_storage_bucket', 'bkt-1', 'buckets', liveBucket, cloudStorageBucket([deleteAfter(30)], 'NEARLINE')),
    ], drift);
    const second = view([
      change(JOB, 'google_cloud_run_v2_job', 'job-1', 'jobs', liveJob, cloudRunJob([plain('DEBUG', '1'), plain('MODE', 'full')], 5)),
      change(DB, 'google_sql_database_instance', 'db-1', 'databases', liveDb,
        sqlInstance('main', { temp_file_limit: '1048576', work_mem: '4096', max_connections: '100' }, 'db-custom-2-7680')),
      change(BUCKET, 'google_storage_bucket', 'bkt-1', 'buckets', liveBucket, cloudStorageBucket([deleteAfter(30), toNearline], 'NEARLINE')),
    ], drift);
    // Without keeping, the general check names each of them as set back.
    expect(describeOutsideChanges(first, new Map([['job-1', 'nightly'], ['db-1', 'main'], ['bkt-1', 'uploads-a1b2']]))).toEqual([
      'Job nightly: removes the variable DEBUG, set outside Soldeck.',
      'Database main: the database flags were changed outside Soldeck. This change sets them back to what Soldeck has saved.',
      'Bucket uploads-a1b2: the lifecycle rules were changed outside Soldeck. This change sets them back to what Soldeck has saved.',
    ]);

    const resources = [jobResource({ maxRetries: 5 }), databaseResource({ tierPreset: 'medium' }), bucketResource({ storageClass: 'NEARLINE' })];
    const { result, tfvars } = await planTwice(first, second, resources, [jobResource(), databaseResource(), bucketResource()]);
    expect(tfvars).toHaveLength(2);
    expect(tfvars[0].jobs['job-1']).not.toHaveProperty('kept_env');
    expect(tfvars[1].jobs['job-1']).toMatchObject({ kept_env: [{ name: 'DEBUG', value: '1' }] });
    expect(tfvars[1].databases['db-1']).toMatchObject({ kept_flags: { temp_file_limit: '1048576' } });
    expect(tfvars[1].buckets['bkt-1']).toMatchObject({
      kept_lifecycle_rules: [{ action: { type: 'SetStorageClass', storage_class: 'NEARLINE' }, condition: { age: 7, matches_prefix: ['logs/'] } }],
    });
    expect(result.outsideChanges).toBeUndefined();
    expect(result.planOutput).toContain('Job nightly keeps the variable DEBUG, set outside Soldeck.');
    expect(result.planOutput).toContain('Database main keeps the database flag temp_file_limit, set outside Soldeck.');
    expect(result.planOutput).toContain('Bucket uploads-a1b2 keeps 1 lifecycle rule added outside Soldeck.');
    expect(result.planOutput).not.toMatch(/sets (it|them) back|removes the variable|1048576/);
  });

  it('plans once when nothing set outside Soldeck would be removed', async () => {
    const job = cloudRunJob([plain('MODE', 'full')]);
    const plan = view([change(JOB, 'google_cloud_run_v2_job', 'job-1', 'jobs', job, cloudRunJob([plain('MODE', 'full')], 5))]);
    const { tfvars } = await planTwice(plan, plan, [jobResource({ maxRetries: 5 })], [jobResource()]);
    expect(tfvars).toHaveLength(1);
  });

  it('plans once when what was kept at the last apply is still live: the first plan is given it from the stored state', async () => {
    // Soldeck's last apply kept DEBUG; OpenTofu stored it. Nothing changed outside Soldeck since.
    const live = cloudRunJob([plain('MODE', 'full'), plain('DEBUG', '1')]);
    const plan = view([change(JOB, 'google_cloud_run_v2_job', 'job-1', 'jobs', live, cloudRunJob([plain('MODE', 'full'), plain('DEBUG', '1')], 5))]);
    const { result, tfvars } = await planWith([plan], [jobResource({ maxRetries: 5 })], [jobResource()], { stored: { [JOB]: live } });
    expect(tfvars).toHaveLength(1);
    expect(tfvars[0].jobs['job-1']).toMatchObject({ kept_env: [{ name: 'DEBUG', value: '1' }] });
    expect(result.planOutput).toContain('Job nightly keeps the variable DEBUG, set outside Soldeck.');
  });

  it('plans again when a setting kept at the last apply was removed outside Soldeck since: it is not set again', async () => {
    const stored = cloudRunJob([plain('MODE', 'full'), plain('DEBUG', '1')]);
    const live = cloudRunJob([plain('MODE', 'full')]);
    const first = view([change(JOB, 'google_cloud_run_v2_job', 'job-1', 'jobs', live, cloudRunJob([plain('MODE', 'full'), plain('DEBUG', '1')], 5))]);
    const second = view([change(JOB, 'google_cloud_run_v2_job', 'job-1', 'jobs', live, cloudRunJob([plain('MODE', 'full')], 5))]);
    const { result, tfvars } = await planWith([first, second], [jobResource({ maxRetries: 5 })], [jobResource()], { stored: { [JOB]: stored } });
    expect(tfvars).toHaveLength(2);
    expect(tfvars[0].jobs['job-1']).toMatchObject({ kept_env: [{ name: 'DEBUG', value: '1' }] });
    expect(tfvars[1].jobs['job-1']).not.toHaveProperty('kept_env');
    expect(result.planOutput).not.toContain('keeps the variable');
  });

  it('deleting one resource keeps what was set outside Soldeck on every other resource', async () => {
    // Deleting the bucket plans every other resource at its last applied spec (structural-worker.ts).
    const stored = cloudRunJob([plain('MODE', 'full')]);
    const live = cloudRunJob([plain('MODE', 'full'), plain('DEBUG', '1')]);
    const deleteBucket = change(BUCKET, 'google_storage_bucket', 'bkt-1', 'buckets', cloudStorageBucket([deleteAfter(30)]), null, ['delete']);
    const first = view([change(JOB, 'google_cloud_run_v2_job', 'job-1', 'jobs', live, stored), deleteBucket],
      [change(JOB, 'google_cloud_run_v2_job', 'job-1', 'jobs', stored, live)]);
    const second = view([change(JOB, 'google_cloud_run_v2_job', 'job-1', 'jobs', live, live, ['no-op']), deleteBucket]);
    const { result, tfvars } = await planWith([first, second], [jobResource()], [jobResource(), bucketResource()],
      { action: 'destroy', resourceId: 'bkt-1' });
    expect(tfvars).toHaveLength(2);
    expect(tfvars[1].jobs['job-1']).toMatchObject({ kept_env: [{ name: 'DEBUG', value: '1' }] });
    expect(result.outsideChanges).toBeUndefined();
    expect(result.planOutput).not.toContain('removes the variable DEBUG');
  });

  it('names what is kept only for the resources the change updates', async () => {
    // The job is updated (maximum retries); the database keeps its outside flag but is not touched.
    const liveJob = cloudRunJob([plain('MODE', 'full'), plain('DEBUG', '1')]);
    const liveDb = sqlInstance('main', { work_mem: '4096', max_connections: '100', temp_file_limit: '1048576' });
    const plan = view([
      change(JOB, 'google_cloud_run_v2_job', 'job-1', 'jobs', liveJob, cloudRunJob([plain('MODE', 'full'), plain('DEBUG', '1')], 5)),
      change(DB, 'google_sql_database_instance', 'db-1', 'databases', liveDb, liveDb, ['no-op']),
    ]);
    const { result, tfvars } = await planWith([plan], [jobResource({ maxRetries: 5 }), databaseResource()], [jobResource(), databaseResource()],
      { stored: { [JOB]: liveJob, [DB]: liveDb } });
    expect(tfvars).toHaveLength(1);
    expect(tfvars[0].databases['db-1']).toMatchObject({ kept_flags: { temp_file_limit: '1048576' } });
    expect(result.planOutput).toContain('Job nightly keeps the variable DEBUG');
    expect(result.planOutput).not.toContain('temp_file_limit');
  });

  it('does not write back a kept lifecycle rule whose only condition is zero when it writes the rules: it says so and waits', async () => {
    const emptyAll = rule('Delete', {});
    const live = cloudStorageBucket([deleteAfter(30), emptyAll]);
    // The user changes "delete objects after" from 30 to 45 days: the rules are written, the zero-only rule with them.
    const withRule = view([change(BUCKET, 'google_storage_bucket', 'bkt-1', 'buckets', live, cloudStorageBucket([deleteAfter(45), emptyAll]))]);
    const without = view([change(BUCKET, 'google_storage_bucket', 'bkt-1', 'buckets', live, cloudStorageBucket([deleteAfter(45)]))]);
    const { result, tfvars } = await planWith([withRule, without], [bucketResource({ lifecycle: { deleteAfterDays: 45 } })], [bucketResource()],
      { resourceId: 'bkt-1', stored: { [BUCKET]: live } });
    expect(tfvars).toHaveLength(2);
    expect(tfvars[0].buckets['bkt-1']).toHaveProperty('kept_lifecycle_rules');
    expect(tfvars[1].buckets['bkt-1']).not.toHaveProperty('kept_lifecycle_rules');
    const sentence = 'Bucket uploads-a1b2: removes the lifecycle rule Delete added outside Soldeck, whose only condition is zero ' +
      '(such as "age 0 days"). This change writes the bucket\'s lifecycle rules, and Soldeck cannot write back such a rule: ' +
      'it could reach Cloud Storage with no condition at all. Add it again in the Cloud Console after this change if you still need it.';
    expect(result.outsideChanges).toEqual([sentence]);
    expect(result.planOutput).toContain(sentence);
  });

  it('keeps such a rule untouched while the change does not write the bucket\'s lifecycle rules', async () => {
    const emptyAll = rule('Delete', {});
    const live = cloudStorageBucket([deleteAfter(30), emptyAll]);
    const plan = view([change(BUCKET, 'google_storage_bucket', 'bkt-1', 'buckets', live,
      { ...cloudStorageBucket([deleteAfter(30), emptyAll]), storage_class: 'NEARLINE' })]);
    const { result, tfvars } = await planWith([plan], [bucketResource({ storageClass: 'NEARLINE' })], [bucketResource()],
      { resourceId: 'bkt-1', stored: { [BUCKET]: live } });
    expect(tfvars).toHaveLength(1);
    expect(tfvars[0].buckets['bkt-1']).toHaveProperty('kept_lifecycle_rules');
    expect(result.outsideChanges).toBeUndefined();
  });

  it('with the Cloud Run API off, keeps the Service variables kept at the last apply, from the stored state', async () => {
    const service: PlannedResource = { id: 'svc-1', resourceType: 'service', spec: { name: 'api', port: 8080, cpuPreset: '1',
      memoryPreset: '512Mi', minInstances: 0, maxInstances: 3, ingress: 'all', env: [{ name: 'MODE', value: 'full' }] } as unknown as ServiceSpec };
    const storedService = { name: 'api', template: [{ containers: [{ image: 'img', env: [plain('MODE', 'full'), fromSecret('API_KEY', 'console-key', '2')] }] }] };
    expect(storedServiceEnv(new Map([['google_cloud_run_v2_service.services["svc-1"]', storedService]]), [service]))
      .toEqual(new Map([['svc-1', [{ name: 'MODE', value: 'full' }, { name: 'API_KEY', secret: 'console-key', version: '2' }]]]));

    // The waiting preview of a change to the Service while the Cloud Run API is off: the live
    // variables cannot be read, so the ones the last apply kept are passed back from the stored state.
    const readServiceEnv = vi.fn(async () => null);
    const plan = view([change('google_cloud_run_v2_service.services["svc-1"]', 'google_cloud_run_v2_service', 'svc-1', 'services',
      storedService, storedService, ['no-op'])]);
    const { tfvars } = await planWith([plan], [service], [service], {
      resourceId: 'svc-1', previewOnly: true, stored: { 'google_cloud_run_v2_service.services["svc-1"]': storedService },
      adapter: { readServiceEnv, listMissingApis: async () => ['run.googleapis.com'] },
    });
    expect(readServiceEnv).not.toHaveBeenCalled();
    expect(tfvars[0].services['svc-1']).toMatchObject({ kept_env: [{ name: 'API_KEY', secret: 'console-key', version: '2' }] });
  });
});

describe('what an apply that did not finish tried to set is Soldeck\'s', () => {
  // The last successful apply set MODE; a later apply that failed part-way tried to add DEBUG (and the
  // flag temp_file_limit) and may have written it. The user then took it out in Soldeck. It is removed,
  // not kept as if someone had set it outside Soldeck.
  it('a Job variable, a database flag and a Service variable an unfinished apply tried to set are not kept', () => {
    const live = cloudRunJob([plain('MODE', 'full'), plain('DEBUG', '1')]);
    const plan = view([change(JOB, 'google_cloud_run_v2_job', 'job-1', 'jobs', live, cloudRunJob([plain('MODE', 'full')], 5))]);
    const attempted = jobResource({ env: [{ name: 'MODE', value: 'full' }, { name: 'DEBUG', value: '1' }] });
    expect(keepOutsideSettings(plan, [jobResource({ maxRetries: 5 })], [jobResource()])).not.toBeNull();
    expect(keepOutsideSettings(plan, [jobResource({ maxRetries: 5 })], [jobResource(), attempted])).toBeNull();

    const liveDb = sqlInstance('main', { work_mem: '4096', max_connections: '100', temp_file_limit: '1048576' });
    const dbPlan = view([change(DB, 'google_sql_database_instance', 'db-1', 'databases', liveDb, sqlInstance('main', { work_mem: '4096', max_connections: '100' }))]);
    expect(keepOutsideSettings(dbPlan, [databaseResource()], [databaseResource(),
      databaseResource({ databaseFlags: { work_mem: '4096', temp_file_limit: '1048576' } })])).toBeNull();

    const service: PlannedResource = { id: 'svc-1', resourceType: 'service', spec: { name: 'api', port: 8080, cpuPreset: '1',
      memoryPreset: '512Mi', minInstances: 0, maxInstances: 3, ingress: 'all', env: [{ name: 'MODE', value: 'full' }] } as unknown as ServiceSpec };
    const attemptedService = { ...service, spec: { ...service.spec, env: [{ name: 'MODE', value: 'full' }, { name: 'DEBUG', value: '1' }] } } as PlannedResource;
    const liveEnv = new Map([['svc-1', [{ name: 'MODE', value: 'full' }, { name: 'DEBUG', value: '1' }]]]);
    expect(keepOutsideServiceEnv([service], [service], liveEnv)[0].spec).toHaveProperty('keptEnv');
    expect(keepOutsideServiceEnv([service], [service, attemptedService], liveEnv)[0].spec).not.toHaveProperty('keptEnv');
    // And its removal is described as Soldeck's own, not as "set outside Soldeck".
    const serviceAddress = 'google_cloud_run_v2_service.services["svc-1"]';
    const withEnv = (env: unknown[]) => ({ name: 'api', template: [{ containers: [{ image: 'img', env }] }] });
    const servicePlan = view([change(serviceAddress, 'google_cloud_run_v2_service', 'svc-1', 'services',
      withEnv([plain('MODE', 'full'), plain('DEBUG', '1')]), withEnv([plain('MODE', 'full')]))]);
    expect(describeServiceChanges(servicePlan, [service], [service]).outsideChanges)
      .toEqual(['Service api: removes the variable DEBUG, which was set outside Soldeck.']);
    const described = describeServiceChanges(servicePlan, [service], [service], [attemptedService]);
    expect(described.outsideChanges).toEqual([]);
    expect(described.lines).toEqual(['Service api, environment variables: removes DEBUG.']);
  });
});

describe('lifecycle rules that cannot be written back', () => {
  it('a rule with only zero or empty conditions sends no condition, unless a send_*_if_zero asks for the zero', () => {
    expect(sendsNoCondition({ action: { type: 'Delete' }, condition: { age: 0, with_state: 'ANY', send_age_if_zero: false } })).toBe(true);
    expect(sendsNoCondition({ action: { type: 'Delete' }, condition: { age: 0, send_age_if_zero: true } })).toBe(false);
    expect(sendsNoCondition({ action: { type: 'Delete' }, condition: { age: 0, with_state: 'ARCHIVED' } })).toBe(false);
    expect(sendsNoCondition({ action: { type: 'Delete' }, condition: { age: 1 } })).toBe(false);
    expect(sendsNoCondition({ action: { type: 'Delete' }, condition: { age: 0, matches_prefix: ['tmp/'] } })).toBe(false);
  });

  it('is dropped only from a bucket whose rules the plan writes', () => {
    const resource = { ...bucketResource(), spec: { ...bucketResource().spec,
      keptLifecycleRules: [{ action: { type: 'Delete' }, condition: { age: 0 } }, { action: { type: 'Delete' }, condition: { age: 1 } }] } } as unknown as PlannedResource;
    const same = cloudStorageBucket([deleteAfter(30)]);
    expect(dropUnsafeKeptRules(view([change(BUCKET, 'google_storage_bucket', 'bkt-1', 'buckets', same, { ...same, storage_class: 'NEARLINE' })]), [resource])).toBeNull();
    const dropped = dropUnsafeKeptRules(view([change(BUCKET, 'google_storage_bucket', 'bkt-1', 'buckets', same, cloudStorageBucket([deleteAfter(45)]))]), [resource]);
    expect((dropped?.resources[0].spec as { keptLifecycleRules?: unknown[] }).keptLifecycleRules).toEqual([{ action: { type: 'Delete' }, condition: { age: 1 } }]);
    expect(dropped?.sentences).toHaveLength(1);
  });
});

describe('zero conditions of kept lifecycle rules', () => {
  // Answers of a real bucket (provider google 7.21, Cloud Storage JSON API). Rules added with gcloud:
  // "prefix tmp/, days since noncurrent 0" and "prefix logs/, days since custom time 0". OpenTofu's
  // refreshed state has 0 in every unset numeric condition and every send_*_if_zero false, so it
  // cannot tell them apart from "prefix tmp/" alone. Cloud Storage's answer has the explicit zeros.
  // Written back from the state alone, Cloud Storage was left with {"matchesPrefix":["tmp/"]} and
  // {"matchesPrefix":["logs/"]}: rules that delete every object under the prefix.
  const stateRule = (prefix: string) => rule('Delete', { matches_prefix: [prefix], with_state: '' });
  const liveAnswer = [
    { action: { type: 'Delete' }, condition: { age: 30 } },
    { action: { type: 'Delete' }, condition: { matchesPrefix: ['tmp/'], daysSinceNoncurrentTime: 0 } },
    { action: { type: 'Delete' }, condition: { matchesPrefix: ['logs/'], daysSinceCustomTime: 0 } },
  ];
  const kept = () => keepOutsideSettings(new Map([[BUCKET, cloudStorageBucket([deleteAfter(30), stateRule('tmp/'), stateRule('logs/')])]]),
    [bucketResource({ lifecycle: { deleteAfterDays: 45 } })], [bucketResource()])!;

  it('sends the zeros Cloud Storage has and leaves out the ones it has not', () => {
    expect(bucketsNeedingLiveRules(kept())).toEqual(new Map([['bkt-1', 'uploads-a1b2']]));
    const [bucket] = resolveKeptRuleZeros(kept(), new Map([['bkt-1', liveAnswer]]), true);
    expect(buildOpenTofuVariables(environment, [bucket]).buckets?.['bkt-1']).toMatchObject({
      kept_lifecycle_rules: [
        { action: { type: 'Delete' }, condition: { matches_prefix: ['tmp/'], days_since_noncurrent_time: 0, send_days_since_noncurrent_time_if_zero: true } },
        { action: { type: 'Delete' }, condition: { matches_prefix: ['logs/'], days_since_custom_time: 0, send_days_since_custom_time_if_zero: true } },
      ],
    });
    const [tmp, logs] = (bucket.spec as unknown as { keptLifecycleRules: { condition: Record<string, unknown> }[] }).keptLifecycleRules;
    expect(Object.keys(tmp.condition)).not.toEqual(expect.arrayContaining(['age']));
    expect(tmp.condition).not.toHaveProperty('days_since_custom_time');
    expect(logs.condition).not.toHaveProperty('days_since_noncurrent_time');
    // A rule whose only condition is "age 0" is then sent with its zero, so it is no longer dropped.
    expect(sendsNoCondition({ action: { type: 'Delete' }, condition: { age: 0, send_age_if_zero: true } })).toBe(false);
  });

  it('stops the plan, with nothing changed, when Cloud Storage has no such rule', () => {
    expect(() => resolveKeptRuleZeros(kept(), new Map([['bkt-1', liveAnswer.slice(0, 2)]]), true))
      .toThrow(/lifecycle rules of the bucket uploads-a1b2 changed while Soldeck read them.*Nothing was changed/);
    expect(resolveKeptRuleZeros(kept(), new Map([['bkt-1', liveAnswer.slice(0, 2)]]), false)[0].spec)
      .toMatchObject({ keptLifecycleRules: [{ condition: { send_days_since_noncurrent_time_if_zero: true } }, { condition: { matches_prefix: ['logs/'] } }] });
  });

  it('reads the rules from Cloud Storage before the runner writes them back', async () => {
    const bucket = cloudStorageBucket([deleteAfter(30), stateRule('tmp/'), stateRule('logs/')]);
    const plan = view([change(BUCKET, 'google_storage_bucket', 'bkt-1', 'buckets', bucket, { ...bucket, lifecycle_rule: [deleteAfter(45)] })]);
    const root = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.tofu-test-'));
    const tfvars: Record<string, Record<string, Record<string, unknown>>>[] = [];
    const execute = vi.fn(async (args: readonly string[], { cwd }: { cwd: string }) => {
      if (args[0] === 'init') await writeFile(join(cwd, '.terraform.lock.hcl'), '');
      if (args[0] === 'plan') {
        tfvars.push(JSON.parse(await readFile(join(cwd, 'terraform.tfvars.json'), 'utf8')));
        await writeFile(join(cwd, args.find(arg => arg.startsWith('-out='))!.slice(5)), '');
        return JSON.stringify({ type: 'change_summary', changes: { add: 0, change: 1, remove: 0 } });
      }
      if (args[0] === 'show') return JSON.stringify(plan);
      return '';
    });
    const readBucketLifecycle = vi.fn(async () => liveAnswer);
    try {
      const adapter = new GcpOpenTofuStructuralAdapter({
        stateBucket: 'soldeck-state', artifactStore: new InMemoryStructuralArtifactStore(), workDirectory: root,
        planDirectory: join(root, 'plans'), accessToken: async () => 'token', execute, readBucketLifecycle,
      });
      await adapter.planEnvironment({ ...environment, resourceId: 'bkt-1', appliedDatabaseWorkloads: [bucketResource()] }, [bucketResource({ lifecycle: { deleteAfterDays: 45 } })]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
    expect(readBucketLifecycle).toHaveBeenCalledTimes(1);
    expect(readBucketLifecycle).toHaveBeenCalledWith('example-project', 'uploads-a1b2', 'token');
    expect(tfvars.at(-1)?.buckets['bkt-1']).toMatchObject({
      kept_lifecycle_rules: [
        { condition: { matches_prefix: ['tmp/'], send_days_since_noncurrent_time_if_zero: true } },
        { condition: { matches_prefix: ['logs/'], send_days_since_custom_time_if_zero: true } },
      ],
    });
  });
});
