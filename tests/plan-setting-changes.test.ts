import { describe, expect, it } from 'vitest';
import type { OpenTofuEnvironment, PlannedResource, ServiceSpec } from '../packages/core/src/managed-resources';
import type { DatabaseSpec, BucketSpec, JobSpec } from '../packages/core/src/managed-extras';
import { parseOpenTofuPlan } from '../apps/worker/src/opentofu-plan-checks';
import { describePlannedSettings } from '../apps/worker/src/plan-setting-changes';
import { FakeOpenTofuExecutionAdapter } from '../packages/core/src/fakes/managed-resources';
import { settingChangeLine, SETTING_WORDS } from '../packages/core/src/setting-change-words';
import {
  ownership, env, secretEnv, service, serviceUnknown, withoutUnknown, job, database, databaseSensitive, bucket, condition, ageRule, versionsRule, change, SERVICE, serviceChange,
} from './plan-json-fixtures';

// The change preview lists, under each resource line, the settings that change. The plan JSON
// (plan-json-fixtures.ts) has the shape `tofu show -json` gives for a saved plan with the google provider
// (7.x): blocks are lists of one object, `after_unknown` marks values known only after applying (they are
// left out of `after`), `before_sensitive`/`after_sensitive` mark values that must never be shown, and
// `resource_drift` holds what changed in Google Cloud since Soldeck's last apply.

describe('the settings a Service update changes', () => {
  it('lists max instances, memory and CPU with plain names and units, not output-only fields', () => {
    const before = service();
    const after = withoutUnknown(service({ max: 2, memory: '1Gi', cpu: '2' }), serviceUnknown);
    expect(describePlannedSettings(serviceChange(before, after))).toEqual([
      '  Max instances: 1 → 2',
      '  CPU: 1 vCPU → 2 vCPU',
      '  Memory: 512 MiB → 1 GiB',
    ]);
  });

  it('leaves out the deployed image, the revision name Soldeck set and the variables the Service sentence names', () => {
    const before = service({ revision: 'web-00007-xyz', image: 'europe-docker.pkg.dev/example-project/apps/web@sha256:new' });
    const after = withoutUnknown(service({ max: 3, env: [env('API_URL', 'https://other.example.test'), env('NEW_FLAG', 'x')] }), serviceUnknown);
    const lines = describePlannedSettings(serviceChange(before, after), undefined, { namedVariables: new Set(['API_URL', 'NEW_FLAG']) });
    expect(lines).toEqual(['  Max instances: 1 → 3']);
    // A variable no sentence names is listed under the Service, by name only.
    expect(describePlannedSettings(serviceChange(before, after), undefined, { namedVariables: new Set(['API_URL']) }))
      .toEqual(['  Max instances: 1 → 3', '  Environment variables: adds NEW_FLAG']);
  });

  it('names private network access and a request timeout in plain words', () => {
    const lines = describePlannedSettings(serviceChange(service(), withoutUnknown(service({ vpc: true, timeout: '900s' }), serviceUnknown)));
    expect(lines).toEqual(['  Request timeout: 5 minutes → 15 minutes', '  Private network access: off → on']);
  });

  it('says a value is known after the change when OpenTofu cannot know it yet', () => {
    const after = withoutUnknown(service(), serviceUnknown) as Record<string, unknown>;
    const template = { ...(after.template as Record<string, unknown>[])[0] };
    delete template.service_account;
    const lines = describePlannedSettings(serviceChange(service(), { ...after, template: [template] },
      { after_unknown: { ...serviceUnknown, template: [{ service_account: true }] } }));
    expect(lines).toEqual(['  Runtime service account: sdw-0123456789abcdef0123456789 → known after the change']);
  });

  it('never shows a value OpenTofu marks sensitive', () => {
    const lines = describePlannedSettings(serviceChange(service({ max: 4 }), withoutUnknown(service({ max: 9 }), serviceUnknown), {
      before_sensitive: { template: [{ scaling: [{ max_instance_count: true }] }] },
      after_sensitive: { template: [{ scaling: [{ max_instance_count: true }] }] },
    }));
    expect(lines).toEqual(['  Max instances: changed']);
    expect(lines.join('\n')).not.toMatch(/[49]/);
  });

  it('does not list a setting that an outside-change sentence already names', () => {
    // Memory was set to 1Gi in the console; the plan sets it back to 512Mi and also makes Soldeck's own edit (max 1 → 2).
    const applied = service();
    const live = service({ memory: '1Gi' });
    const planned = withoutUnknown(service({ max: 2 }), serviceUnknown);
    const drift = change(SERVICE, 'google_cloud_run_v2_service', 'svc-1', 'services', ['update'], applied, live);
    expect(describePlannedSettings(serviceChange(live, planned), drift)).toEqual(['  Max instances: 1 → 2']);
  });

  it('counts a setting Soldeck has no plain name for, without its internal path', () => {
    const after = withoutUnknown(service({ max: 2 }), serviceUnknown) as Record<string, unknown>;
    const lines = describePlannedSettings(serviceChange(service(), { ...after, custom_audiences: ['https://aud.example.test'] }));
    expect(lines).toEqual(['  Max instances: 1 → 2', '  and 1 other setting']);
    expect(lines.join('\n')).not.toContain('custom_audiences');
  });

  it('summarises the main settings of a Service being created', () => {
    const after = withoutUnknown(service({ max: 2 }), { ...serviceUnknown, uri: true, uid: true }) as Record<string, unknown>;
    const created = change(SERVICE, 'google_cloud_run_v2_service', 'svc-1', 'services', ['create'], null, after,
      { after_unknown: { ...serviceUnknown, uri: true, uid: true } });
    expect(describePlannedSettings(created)).toEqual([
      '  Memory: 512 MiB, CPU: 1 vCPU, Min instances: 0, Max instances: 2, Port: 8080, Ingress: all traffic (reachable from the internet)',
    ]);
  });

  it('names CPU always allocated on a Service being created, and only then', () => {
    const after = withoutUnknown(service({ max: 1 }), { ...serviceUnknown, uri: true, uid: true }) as Record<string, unknown>;
    const template = (after.template as Record<string, unknown>[])[0]!;
    const containers = (template.containers as Record<string, unknown>[]).map(container => ({
      ...container, resources: [{ ...((container.resources as Record<string, unknown>[] | undefined)?.[0] ?? {}), cpu_idle: false }],
    }));
    const always = { ...after, template: [{ ...template, containers }] };
    expect(describePlannedSettings(change(SERVICE, 'google_cloud_run_v2_service', 'svc-1', 'services', ['create'], null, always,
      { after_unknown: { ...serviceUnknown, uri: true, uid: true } }))[0]).toContain('CPU: 1 vCPU, CPU allocated: always, Min instances: 0');
  });
});

describe('the settings a Job, Database, Bucket and Scheduler job update changes', () => {
  const JOB = 'google_cloud_run_v2_job.jobs["job-1"]';

  it('lists a Job\'s retries and timeout, and its variables by name only', () => {
    const before = job();
    const after = job({ retries: 5, timeout: '3600s', env: [env('MODE', 'quick'), env('LOG_LEVEL', 'debug-zz7'), secretEnv('DB_PASSWORD', 'db-password')] });
    const lines = describePlannedSettings(change(JOB, 'google_cloud_run_v2_job', 'job-1', 'jobs', ['update'], before, after,
      { after_unknown: { etag: true, generation: true, update_time: true } }));
    expect(lines).toEqual([
      '  Max retries: 3 → 5',
      '  Task timeout: 10 minutes → 1 hour',
      '  Environment variables: adds LOG_LEVEL; changes MODE',
    ]);
    expect(lines.join('\n')).not.toMatch(/quick|debug-zz7|full/);
  });

  it('says a Job\'s command changed without printing it', () => {
    const lines = describePlannedSettings(change(JOB, 'google_cloud_run_v2_job', 'job-1', 'jobs', ['update'], job(),
      job({ command: ['node', 'run.js', '--token=abc123'] })));
    expect(lines).toEqual(['  Container command: changed']);
  });

  const DATABASE = 'google_sql_database_instance.databases["db-1"]';
  it('lists a Database\'s tier, storage, deletion protection once, and flags by name', () => {
    const before = database();
    const after = database({ tier: 'db-custom-2-7680', disk: 20, protection: false,
      flags: [{ name: 'cloudsql.iam_authentication', value: 'on' }, { name: 'max_connections', value: '200' }] });
    const lines = describePlannedSettings(change(DATABASE, 'google_sql_database_instance', 'db-1', 'databases', ['update'], before, after,
      { after_unknown: { settings: [{ version: true }] }, before_sensitive: databaseSensitive, after_sensitive: databaseSensitive }));
    expect(lines).toEqual([
      '  Deletion protection: on → off',
      '  Database tier: db-f1-micro → db-custom-2-7680',
      '  Storage: 10 GB → 20 GB',
      '  Database flag max_connections: not set → 200',
    ]);
  });

  it('counts a sensitive setting that changes without showing it', () => {
    const before = database();
    const after = { ...database(), root_password: 'hunter2-zz' };
    const lines = describePlannedSettings(change(DATABASE, 'google_sql_database_instance', 'db-1', 'databases', ['update'], before, after,
      { before_sensitive: databaseSensitive, after_sensitive: databaseSensitive }));
    expect(lines).toEqual(['  1 setting changes']);
    expect(lines.join('\n')).not.toMatch(/hunter2|root_password/);
  });

  it('turning on backups names the backups and the backups kept, not the retention unit', () => {
    const before = database({ backups: false }) as ReturnType<typeof database>;
    before.settings[0].backup_configuration = [{ enabled: false, start_time: '', point_in_time_recovery_enabled: false,
      transaction_log_retention_days: 7, binary_log_enabled: false, location: '', backup_retention_settings: [] as never }];
    const lines = describePlannedSettings(change(DATABASE, 'google_sql_database_instance', 'db-1', 'databases', ['update'], before, database()));
    expect(lines).toEqual(['  Automatic backups: off → on', '  Backup start time: not set → 03:00 UTC', '  Backups kept: not set → 7']);
  });

  it('summarises a Database being created', () => {
    const after = database({ tier: 'db-custom-2-7680', disk: 65536 });
    expect(describePlannedSettings(change(DATABASE, 'google_sql_database_instance', 'db-1', 'databases', ['create'], null, after,
      { after_unknown: { connection_name: true, self_link: true } }))).toEqual([
      '  PostgreSQL version: 16, Database tier: db-custom-2-7680, Storage: 65536 GB, Availability: one zone, Automatic backups: on, Point-in-time recovery: off, Deletion protection: on',
    ]);
  });

  const BUCKET = 'google_storage_bucket.buckets["bkt-1"]';
  it('lists a Bucket\'s versioning, labels and lifecycle rules in plain words', () => {
    const before = bucket();
    const after = bucket({ versioning: true, labels: { team: 'shop' }, rules: [ageRule(60), versionsRule(3)] });
    expect(describePlannedSettings(change(BUCKET, 'google_storage_bucket', 'bkt-1', 'buckets', ['update'], before, after))).toEqual([
      '  Object versioning: off → on',
      '  Lifecycle rule removed: delete files older than 30 days',
      '  Lifecycle rule added: delete files older than 60 days',
      '  Lifecycle rule added: keep 3 older versions of each file',
      '  Label team: web → shop',
    ]);
  });

  it('does not list a lifecycle rule kept from outside Soldeck, nor the install label', () => {
    const outside = { action: [{ type: 'SetStorageClass', storage_class: 'NEARLINE' }], condition: condition({ age: 90 }) };
    const before = bucket({ rules: [ageRule(30), outside] });
    const planned = bucket({ storageClass: 'NEARLINE', rules: [outside, ageRule(30)] });
    const after = { ...planned, labels: { ...planned.labels, 'soldeck-install': 'install-1' } };
    expect(describePlannedSettings(change(BUCKET, 'google_storage_bucket', 'bkt-1', 'buckets', ['update'], before, after)))
      .toEqual(['  Storage class: STANDARD → NEARLINE']);
  });

  it('a new Bucket: a block the configuration leaves out (versioning never chosen) is not "known after the change"', () => {
    // As the real plan of a new Bucket without a versioning choice: no versioning block in `after`, the whole block unknown.
    const { versioning: _left, ...planned } = bucket();
    const created = change(BUCKET, 'google_storage_bucket', 'bkt-1', 'buckets', ['create'], null, planned,
      { after_unknown: { versioning: true, self_link: true, url: true } });
    const [line] = describePlannedSettings(created);
    expect(line).toContain('Storage class: STANDARD');
    expect(line).not.toContain('known after the change');
    expect(line).not.toContain('Object versioning');
    // Chosen: the value is shown.
    expect(describePlannedSettings(change(BUCKET, 'google_storage_bucket', 'bkt-1', 'buckets', ['create'], null, bucket({ versioning: true }))).join(''))
      .toContain('Object versioning: on');
    // Set but not known yet (a value OpenTofu learns at apply): still said so.
    const { versioning: _unset, ...withBlock } = bucket();
    expect(describePlannedSettings(change(BUCKET, 'google_storage_bucket', 'bkt-1', 'buckets', ['create'], null, { ...withBlock, versioning: [{}] },
      { after_unknown: { versioning: [{ enabled: true }] } })).join('')).toContain('Object versioning: known after the change');
  });

  it('hides labels a sensitive value went into', () => {
    const lines = describePlannedSettings(change(BUCKET, 'google_storage_bucket', 'bkt-1', 'buckets', ['update'], bucket(),
      bucket({ labels: { team: 'secret-team-zz' } }), { after_sensitive: { labels: true } }));
    expect(lines).toEqual(['  Labels: changed']);
  });

  it('lists a Scheduler job\'s schedule', () => {
    const scheduler = (schedule: string) => ({
      name: 'env-1-nightly', region: 'europe-west1', project: 'example-project', schedule, time_zone: 'Etc/UTC', paused: false,
      state: 'ENABLED', description: 'Managed by Soldeck', attempt_deadline: '180s', retry_config: [], app_engine_http_target: [], pubsub_target: [],
      http_target: [{ http_method: 'POST', uri: 'https://run.googleapis.com/v2/projects/example-project/locations/europe-west1/jobs/nightly:run',
        headers: {}, body: '', oauth_token: [{ service_account_email: 'sds-1@example-project.iam.gserviceaccount.com', scope: '' }], oidc_token: [] }],
    });
    expect(describePlannedSettings(change('google_cloud_scheduler_job.jobs["job-1"]', 'google_cloud_scheduler_job', 'job-1', 'jobs', ['update'],
      scheduler('0 3 * * *'), scheduler('*/15 * * * *'), { after_unknown: { state: true } }))).toEqual(['  Schedule: 0 3 * * * → */15 * * * *']);
  });

  it('lists a subnet\'s range and a private service range being replaced, with why', () => {
    const subnet = (range: string) => ({ name: 'env-1', region: 'europe-west1', network: 'projects/example-project/global/networks/env-1',
      ip_cidr_range: range, private_ip_google_access: true, description: 'Managed by Soldeck', gateway_address: '10.8.0.1', fingerprint: 'f',
      self_link: 's', id: 'i', secondary_ip_range: [], log_config: [], purpose: 'PRIVATE', stack_type: 'IPV4_ONLY' });
    expect(describePlannedSettings(change('google_compute_subnetwork.private[0]', 'google_compute_subnetwork', 0, 'private', ['update'],
      subnet('10.8.0.0/24'), subnet('10.8.0.0/20')))).toEqual(['  IP range: 10.8.0.0/24 → 10.8.0.0/20']);
    const range = (prefix: number) => ({ name: 'env-1', address: '10.9.0.0', address_type: 'INTERNAL', purpose: 'VPC_PEERING',
      prefix_length: prefix, network: 'projects/example-project/global/networks/env-1', labels: ownership, effective_labels: ownership,
      terraform_labels: ownership, description: 'Managed by Soldeck', self_link: 's', id: 'i', creation_timestamp: 'c' });
    const after = range(20) as Record<string, unknown>;
    delete after.address;
    expect(describePlannedSettings(change('google_compute_global_address.private_services[0]', 'google_compute_global_address', 0,
      'private_services', ['delete', 'create'], range(16), after, { after_unknown: { address: true, id: true, self_link: true },
        replace_paths: [['prefix_length']] }, { action_reason: 'replace_because_cannot_update' }))).toEqual([
      // The address is only known once the range is made again; the change does not set it, so it is not listed.
      '  Range size: /16 → /20',
      '  Replaced because Google Cloud cannot change range size in place.',
    ]);
    // A new private range names its size. A load balancer's public address is one address and has none.
    expect(describePlannedSettings(change('google_compute_global_address.private_services[0]', 'google_compute_global_address', 0,
      'private_services', ['create'], null, after, { after_unknown: { address: true, id: true, self_link: true } })))
      .toEqual(['  Range size: /20']);
    const publicAddress = { name: 'env-1-lb', description: 'Managed by Soldeck', labels: ownership, effective_labels: ownership,
      terraform_labels: ownership };
    expect(describePlannedSettings(change('google_compute_global_address.lb[0]', 'google_compute_global_address', 0,
      'lb', ['create'], null, publicAddress, { after_unknown: { address: true, address_type: true, prefix_length: true,
        id: true, self_link: true } }))).toEqual([]);
  });

  it('lists a grant\'s member being replaced', () => {
    const grant = (member: string) => ({ secret_id: 'projects/example-project/secrets/db-password', role: 'roles/secretmanager.secretAccessor',
      member, etag: 'e', id: 'i', condition: [], project: 'example-project' });
    expect(describePlannedSettings(change('google_secret_manager_secret_iam_member.runtime["s/service/a"]',
      'google_secret_manager_secret_iam_member', 's/service/a', 'runtime', ['delete', 'create'],
      grant('serviceAccount:old@example-project.iam.gserviceaccount.com'), grant('serviceAccount:new@example-project.iam.gserviceaccount.com'),
      { replace_paths: [['member']] }))).toEqual([
      '  Member: serviceAccount:old@example-project.iam.gserviceaccount.com → serviceAccount:new@example-project.iam.gserviceaccount.com',
      '  Replaced because Google Cloud cannot change member in place.',
    ]);
  });

  it('counts a secret\'s metadata change Soldeck has no name for', () => {
    const secret = (ttl: string | null) => ({ secret_id: 'db-password', project: 'example-project', labels: ownership, effective_labels: ownership,
      terraform_labels: ownership, annotations: {}, effective_annotations: {}, version_aliases: {}, version_destroy_ttl: ttl, ttl: null,
      expire_time: '', rotation: [], topics: [], name: 'projects/123/secrets/db-password', create_time: 'c', id: 'i',
      replication: [{ auto: [{ customer_managed_encryption: [] }], user_managed: [] }] });
    const lines = describePlannedSettings(change('google_secret_manager_secret.secrets["sec-1"]', 'google_secret_manager_secret', 'sec-1',
      'secrets', ['update'], secret('86400s'), secret(null)));
    expect(lines).toEqual(['  1 setting changes']);
  });
});

describe('the preview of a saved plan', () => {
  const events = (...changes: { action: string; addr: string; type: string; key: unknown; name: string }[]) => [
    ...changes.map(item => ({ type: 'planned_change', change: { action: item.action,
      resource: { addr: item.addr, resource_type: item.type, resource_key: item.key, resource_name: item.name } } })),
    { type: 'change_summary', changes: { add: 0, change: changes.length, remove: 0 } },
  ].map(event => JSON.stringify(event)).join('\n');
  const resources = [{ id: 'svc-1', resourceType: 'service', spec: { name: 'web' } }] as unknown as PlannedResource[];

  it('says which settings an update changes, under the resource line (the old preview said only "~ Update Service web")', () => {
    const view = { format_version: '1.2', planned_values: { root_module: { resources: [] } },
      resource_changes: [serviceChange(service(), withoutUnknown(service({ max: 2 }), serviceUnknown))] };
    const output = parseOpenTofuPlan(events({ action: 'update', addr: SERVICE, type: 'google_cloud_run_v2_service', key: 'svc-1', name: 'services' }),
      resources, view as never).planOutput;
    expect(output).toBe('~ Update Service web\n  Max instances: 1 → 2\nPlan: 0 to add, 1 to change, 0 to destroy.');
  });

  it('has no raw JSON or internal path in any line', () => {
    const view = { format_version: '1.2', planned_values: { root_module: { resources: [] } },
      resource_changes: [serviceChange(service(), { ...withoutUnknown(service({ max: 2, memory: '2Gi' }), serviceUnknown), custom_audiences: ['a'] })] };
    const output = parseOpenTofuPlan(events({ action: 'update', addr: SERVICE, type: 'google_cloud_run_v2_service', key: 'svc-1', name: 'services' }),
      resources, view as never).planOutput;
    expect(output).not.toMatch(/[{}"]|_count|template|custom_audiences/);
  });
});

describe('the fake cloud preview', () => {
  const environment: OpenTofuEnvironment = {
    organizationId: 'org-1', environmentId: 'env-1', projectId: 'example-project', region: 'europe-west1', changeId: 'c1', resourceId: 'svc-1',
  };
  const web = (spec: Partial<ServiceSpec> = {}): PlannedResource => ({ id: 'svc-1', resourceType: 'service', spec: {
    name: 'web', port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 1, ingress: 'public',
    computeDriver: 'cloud_run', env: [{ name: 'API_URL', value: 'https://api.example.test' }], ...spec,
  } as ServiceSpec });
  const db = (spec: Partial<DatabaseSpec> = {}): PlannedResource => ({ id: 'db-1', resourceType: 'database', spec: {
    name: 'bigdb', postgresVersion: 'POSTGRES_16', tierPreset: 'small', storageGb: 65536, privateNetworking: true, boundWorkloads: [],
    deletionProtection: true, ...spec,
  } as DatabaseSpec });

  async function applied(adapter: FakeOpenTofuExecutionAdapter, changeId: string, resources: PlannedResource[]) {
    const scope = { ...environment, changeId, resourceId: resources[0]!.id };
    const plan = await adapter.planEnvironment(scope, resources);
    await adapter.applyEnvironment(scope, plan.planRef);
    return plan;
  }

  it('words creates, updates and deletes like the real preview, with no JSON', async () => {
    const adapter = new FakeOpenTofuExecutionAdapter();
    const created = await applied(adapter, 'c1', [web(), db()]);
    expect(created.planOutput.split('\n').slice(0, 4)).toEqual([
      '+ Create Service web',
      '  Memory: 512 MiB, CPU: 1 vCPU, Min instances: 0, Max instances: 1, Port: 8080, Ingress: all traffic (reachable from the internet)',
      '+ Create Database bigdb',
      '  PostgreSQL version: 16, Database tier: db-custom-1-3840, Storage: 65536 GB, Deletion protection: on',
    ]);
    expect(created.planOutput).not.toMatch(/[{}"]|api\.example\.test/);

    const updated = await applied(adapter, 'c2', [
      web({ maxInstances: 2, memoryPreset: '1Gi', env: [{ name: 'API_URL', value: 'https://new.example.test' }, { name: 'LOG', value: 'x-zz' }] }),
      db({ tierPreset: 'medium', deletionProtection: false, maxConnections: 200 }),
    ]);
    expect(updated.planOutput.split('\n').slice(0, 9)).toEqual([
      '~ Update Service web',
      '  Memory: 512 MiB → 1 GiB',
      '  Max instances: 1 → 2',
      '  Environment variables: adds LOG; changes API_URL',
      '~ Update Database bigdb',
      '  Database tier: db-custom-1-3840 → db-custom-2-7680',
      '  Deletion protection: on → off',
      '  Database flag max_connections: not set → 200',
      'Plan: 0 to add, 2 to change, 0 to destroy.',
    ]);
    expect(updated.planOutput).not.toMatch(/[{}"]|example\.test|x-zz/);

    const removed = await adapter.planEnvironment({ ...environment, changeId: 'c3' }, [web({ maxInstances: 2, memoryPreset: '1Gi',
      env: [{ name: 'API_URL', value: 'https://new.example.test' }, { name: 'LOG', value: 'x-zz' }] })]);
    expect(removed.planOutput.split('\n')[0]).toBe('- Delete Database bigdb');
  });

  it('words a Bucket and a Job like the real preview', async () => {
    const adapter = new FakeOpenTofuExecutionAdapter();
    const media = (spec: Partial<BucketSpec> = {}): PlannedResource => ({ id: 'bkt-1', resourceType: 'bucket',
      spec: { name: 'media-files', storageClass: 'STANDARD', boundWorkloads: [], labels: { team: 'web' }, lifecycle: { deleteAfterDays: 30 }, ...spec } });
    const nightly = (spec: Partial<JobSpec> = {}): PlannedResource => ({ id: 'job-1', resourceType: 'job',
      spec: { name: 'nightly', computeDriver: 'cloud_run', command: [], args: [], cpuPreset: '1', memoryPreset: '512Mi', ...spec } });
    await applied(adapter, 'c1', [media(), nightly()]);
    const plan = await adapter.planEnvironment({ ...environment, changeId: 'c2' }, [
      media({ versioning: true, labels: { team: 'shop' }, lifecycle: { deleteAfterDays: 60, noncurrentVersionsToKeep: 3 } }),
      nightly({ maxRetries: 5, taskTimeoutSeconds: 3600, args: ['--token=abc123'] }),
    ]);
    expect(plan.planOutput.split('\n').slice(0, 10)).toEqual([
      '~ Update Bucket media-files',
      '  Object versioning: not set → on',
      '  Label team: web → shop',
      '  Lifecycle rule removed: delete files older than 30 days',
      '  Lifecycle rule added: delete files older than 60 days',
      '  Lifecycle rule added: keep 3 older versions of each file',
      '~ Update Job nightly',
      '  Container arguments: changed',
      '  Max retries: not set → 5',
      '  Task timeout: not set → 1 hour',
    ]);
    expect(plan.planOutput).not.toContain('abc123');
  });
});

describe('the shared words', () => {
  it('every setting has a plain label and reads the same in both previews', () => {
    for (const [name, words] of Object.entries(SETTING_WORDS)) {
      expect(words.label, name).toMatch(/^[A-Z][A-Za-z0-9 ()-]+$/);
    }
    expect(settingChangeLine('memory', '512Mi', '1Gi')).toBe('  Memory: 512 MiB → 1 GiB');
    expect(settingChangeLine('cpu', '1000m', '2')).toBe('  CPU: 1 vCPU → 2 vCPU');
    expect(settingChangeLine('requestTimeout', 300, '300s')).toBe('');
    expect(settingChangeLine('diskAutoresizeLimit', 0, 200)).toBe('  Storage increase limit: no limit → 200 GB');
    expect(settingChangeLine('ingress', 'private', 'INGRESS_TRAFFIC_ALL')).toBe('  Ingress: internal only → all traffic (reachable from the internet)');
    // Answering only on its domains: still reachable from the internet, so never worded as internal.
    expect(settingChangeLine('ingress', 'INGRESS_TRAFFIC_ALL', 'INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER'))
      .toBe('  Ingress: all traffic (reachable from the internet) → only through its domains (the load balancer)');
    expect(settingChangeLine('availability', 'ZONAL', 'REGIONAL')).toBe('  Availability: one zone → two zones (high availability)');
  });
});
