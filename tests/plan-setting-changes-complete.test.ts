import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { OpenTofuEnvironment, PlannedResource } from '../packages/core/src/managed-resources';
import { parseOpenTofuPlan } from '../apps/worker/src/opentofu-plan-checks';
import { planResourceLabel } from '../apps/worker/src/plan-names';
import { describePlannedSettings, neverListed, type PlanResourceChange } from '../apps/worker/src/plan-setting-changes';
import { describeOutsideChanges } from '../apps/worker/src/outside-changes';
import { describeServiceChanges } from '../apps/worker/src/service-env';
import { FakeOpenTofuExecutionAdapter } from '../packages/core/src/fakes/managed-resources';
import { fakeSettingLines } from '../packages/core/src/fakes/plan-setting-lines';
import { bucket, change, database, env, job, ownership, secretEnv, service, SERVICE, serviceChange } from './plan-json-fixtures';

// A change preview never hides what a change does: every update says what it changes under its line,
// with at least one setting line or "and N other settings"; a list whose order matters says
// "order changed"; a setting that only applies while another is on reads "not used" once that one is
// off; and no sentence or line shows an internal attribute path or starts a line of its own from a
// value set outside Soldeck.

const job2 = (state: { args?: string[]; command?: string[]; volumes?: unknown[]; vpc?: unknown[]; env?: unknown[] } = {}) => {
  const value = job(state.env ? { env: state.env } : {});
  const template = value.template[0]!.template[0]! as Record<string, unknown> & { containers: Record<string, unknown>[] };
  if (state.args) template.containers[0]!.args = state.args;
  if (state.command) template.containers[0]!.command = state.command;
  if (state.volumes) template.volumes = state.volumes;
  if (state.vpc) template.vpc_access = state.vpc;
  return value;
};
const JOB = 'google_cloud_run_v2_job.jobs["job-1"]';
const jobChange = (before: unknown, after: unknown) => change(JOB, 'google_cloud_run_v2_job', 'job-1', 'jobs', ['update'], before, after);
const DB = 'google_sql_database_instance.databases["db-1"]';
const dbChange = (before: unknown, after: unknown, top: Record<string, unknown> = {}) =>
  change(DB, 'google_sql_database_instance', 'db-1', 'databases', ['update'], before, after, {}, top);
function withSettings(value: ReturnType<typeof database>, settings: Record<string, unknown>, backup: Record<string, unknown> = {}) {
  const copy = structuredClone(value);
  Object.assign(copy.settings[0]!, settings);
  Object.assign(copy.settings[0]!.backup_configuration[0]!, backup);
  return copy;
}

describe('a Service update is never a bare line', () => {
  const withEnv = (...entries: unknown[]) => service({ env: entries });
  const pinned = (version: string) => ({ name: 'DB_PASSWORD', value: '', value_source: [{ secret_key_ref: [{ secret: 'db-password', version }] }] });

  it('names a bound Secret pinned to another version, without any value', () => {
    expect(describePlannedSettings(serviceChange(withEnv(env('API_URL', 'a'), pinned('latest')), withEnv(env('API_URL', 'a'), pinned('3')))))
      .toEqual(['  Environment variables: changes DB_PASSWORD (the Secret db-password, version latest → 3)']);
  });

  it('names a Secret bound to or unbound from the Service', () => {
    expect(describePlannedSettings(serviceChange(withEnv(env('API_URL', 'a')), withEnv(env('API_URL', 'a'), secretEnv('DB_PASSWORD', 'db-password')))))
      .toEqual(['  Environment variables: adds DB_PASSWORD (from the Secret db-password)']);
    expect(describePlannedSettings(serviceChange(withEnv(env('API_URL', 'a'), secretEnv('DB_PASSWORD', 'db-password')), withEnv(env('API_URL', 'a')))))
      .toEqual(['  Environment variables: removes DB_PASSWORD (from the Secret db-password)']);
  });

  it('names Soldeck\'s list of external databases and a variable that only moved', () => {
    expect(describePlannedSettings(serviceChange(withEnv(env('SOLDECK_EXTERNAL_DATABASES', '[]')), withEnv(env('SOLDECK_EXTERNAL_DATABASES', '[1]')))))
      .toEqual(['  Environment variables: changes SOLDECK_EXTERNAL_DATABASES (the external databases it connects to)']);
    expect(describePlannedSettings(serviceChange(withEnv(env('A', '1'), env('B', '2')), withEnv(env('B', '2'), env('A', '1')))))
      .toEqual(['  Environment variables: order changed']);
  });

  it('lists in the preview what the Service sentences do not name, and only that', () => {
    const SERVICE_ID = '11111111-1111-4111-8111-111111111111';
    const address = `google_cloud_run_v2_service.services["${SERVICE_ID}"]`;
    const before = withEnv(env('API_URL', 'https://api.example.test'), pinned('latest'));
    const after = withEnv(env('API_URL', 'https://api.example.test'), env('NEW_FLAG', 'x'), pinned('3'));
    const item = change(address, 'google_cloud_run_v2_service', SERVICE_ID, 'services', ['update'], before, after);
    const spec = { name: 'web', port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 1, ingress: 'public',
      computeDriver: 'cloud_run', env: [{ name: 'API_URL', value: 'https://api.example.test' }, { name: 'NEW_FLAG', value: 'x' }] };
    const secret = (version?: string) => ({ id: '22222222-2222-4222-8222-222222222222', resourceType: 'secret',
      spec: { name: 'db-password', boundWorkloads: ['web'], hasValue: true, ...(version ? { version } : {}) } });
    const resources = [{ id: SERVICE_ID, resourceType: 'service', spec }, secret('3')] as unknown as PlannedResource[];
    const applied = [{ id: SERVICE_ID, resourceType: 'service', spec: { ...spec, env: [spec.env[0]] } }, secret()] as unknown as PlannedResource[];
    const view = { resource_changes: [item] } as never;
    const services = describeServiceChanges(view, resources, applied);
    expect(services.lines).toEqual(['Service web, environment variables: adds NEW_FLAG.']);
    const stdout = [
      JSON.stringify({ type: 'planned_change', change: { action: 'update', resource: { addr: address, resource_type: item.type,
        resource_name: 'services', resource_key: SERVICE_ID } } }),
      JSON.stringify({ type: 'change_summary', changes: { add: 0, change: 1, remove: 0 } }),
    ].join('\n');
    expect(parseOpenTofuPlan(stdout, resources, view, services).planOutput.split('\n')).toEqual([
      '~ Update Service web',
      '  Environment variables: changes DB_PASSWORD (the Secret db-password, version latest → 3)',
      'Plan: 0 to add, 1 to change, 0 to destroy.',
    ]);
  });
});

describe('ordered lists compare in order', () => {
  it('says "order changed" when a Job\'s arguments or command only change order', () => {
    expect(describePlannedSettings(jobChange(job2({ args: ['--source', 'a', '--target', 'b'] }), job2({ args: ['--target', 'b', '--source', 'a'] }))))
      .toEqual(['  Container arguments: order changed']);
    expect(describePlannedSettings(jobChange(job2({ command: ['sh', '-c'] }), job2({ command: ['-c', 'sh'] }))))
      .toEqual(['  Container command: order changed']);
    // A changed value is still "changed", never shown.
    expect(describePlannedSettings(jobChange(job2({ args: ['--source', 'a'] }), job2({ args: ['--source', 'c'] }))))
      .toEqual(['  Container arguments: changed']);
  });

  it('says "order changed" when a Job\'s variables only change order', () => {
    expect(describePlannedSettings(jobChange(job2({ env: [env('A', '1'), env('B', '2')] }), job2({ env: [env('B', '2'), env('A', '1')] }))))
      .toEqual(['  Environment variables: order changed']);
  });
});

describe('what a narrowing reader does not read is counted', () => {
  const gcs = { name: 'data', gcs: [{ bucket: 'my-data', read_only: false }], cloud_sql_instance: [] };
  const sql = (instance: string) => ({ name: 'cloudsql', gcs: [], cloud_sql_instance: [{ instances: [`example-project:europe-west1:${instance}`] }] });
  const vpc = (egress: string) => [{ connector: '', egress, network_interfaces: [{ network: 'env-1', subnetwork: 'env-1', tags: [] }] }];

  it('counts a removed Cloud Storage volume and a changed VPC egress on a Job', () => {
    expect(describePlannedSettings(jobChange(job2({ volumes: [gcs] }), job2()))).toEqual(['  1 setting changes']);
    expect(describePlannedSettings(jobChange(job2({ vpc: vpc('ALL_TRAFFIC') }), job2({ vpc: vpc('PRIVATE_RANGES_ONLY') }))))
      .toEqual(['  1 setting changes']);
  });

  it('names a changed Cloud SQL connection and still counts another volume removed in the same change', () => {
    expect(describePlannedSettings(jobChange(job2({ volumes: [gcs, sql('orders')] }), job2({ volumes: [sql('users')] }))))
      .toEqual(['  Cloud SQL connections: orders → users', '  and 1 other setting']);
  });

  it('counts a changed runtime account in another project, named the same', () => {
    const other = job2();
    other.template[0]!.template[0]!.service_account = 'sdw-0123456789abcdef0123456789@other-project.iam.gserviceaccount.com';
    expect(describePlannedSettings(jobChange(job2(), other))).toEqual(['  1 setting changes']);
  });
});

describe('a setting that only applies while another is on', () => {
  it('reads "not used" once automatic storage increase, backups or point-in-time recovery is turned off', () => {
    const before = withSettings(database(), { disk_autoresize: true, disk_autoresize_limit: 50 },
      { point_in_time_recovery_enabled: true, transaction_log_retention_days: 7 });
    expect(describePlannedSettings(dbChange(before, withSettings(before, { disk_autoresize: false, disk_autoresize_limit: 0 }))))
      .toEqual(['  Automatic storage increase: on → off', '  Storage increase limit: 50 GB → not used']);
    expect(describePlannedSettings(dbChange(before, withSettings(before, {}, { enabled: false, start_time: null }))))
      .toEqual(['  Automatic backups: on → off', '  Backup start time: 03:00 UTC → not used']);
    expect(describePlannedSettings(dbChange(before, withSettings(before, {}, { point_in_time_recovery_enabled: false, transaction_log_retention_days: null }))))
      .toEqual(['  Point-in-time recovery: on → off', '  Transaction log retention: 7 days → not used']);
  });

  it('still says "no limit" when the increase is on and unlimited, and only counts a limit not used before or after', () => {
    const before = withSettings(database(), { disk_autoresize: true, disk_autoresize_limit: 50 });
    expect(describePlannedSettings(dbChange(before, withSettings(before, { disk_autoresize_limit: 0 }))))
      .toEqual(['  Storage increase limit: 50 GB → no limit']);
    const off = withSettings(database(), { disk_autoresize: false, disk_autoresize_limit: 50 });
    expect(describePlannedSettings(dbChange(off, withSettings(off, { disk_autoresize_limit: 0, tier: 'db-g1-small' }))))
      .toEqual(['  Database tier: db-f1-micro → db-g1-small', '  and 1 other setting']);
  });

  it('reads the same in fake mode', () => {
    expect(fakeSettingLines('database', { diskAutoresize: true, diskAutoresizeLimitGb: 50 }, { diskAutoresize: false, diskAutoresizeLimitGb: 50 }))
      .toEqual(['  Automatic storage increase: on → off']);
    expect(fakeSettingLines('database', { diskAutoresize: true, diskAutoresizeLimitGb: 50 }, { diskAutoresize: false, diskAutoresizeLimitGb: 0 }))
      .toEqual(['  Automatic storage increase: on → off', '  Storage increase limit: 50 GB → not used']);
  });
});

describe('a disk that grew by itself, and outside sentences in plain words', () => {
  const grown = (disk: number, autoresize = true) => withSettings(database({ disk }), { disk_autoresize: autoresize });

  it('lists a storage edit under the Database line when Google Cloud grew the disk by itself', () => {
    const item = dbChange(grown(20), grown(50));
    const drift = dbChange(grown(10), grown(20));
    expect(describePlannedSettings(item, drift)).toEqual(['  Storage: 20 GB → 50 GB']);
    expect(describeOutsideChanges({ resource_changes: [item], resource_drift: [drift] } as never, new Map([['db-1', 'orders']]))).toEqual([]);
  });

  it('names a disk resized by a person in plain words, never by its internal path', () => {
    const item = dbChange(grown(20, false), grown(50, false));
    const drift = dbChange(grown(10, false), grown(20, false));
    expect(describePlannedSettings(item, drift)).toEqual([]);
    expect(describeOutsideChanges({ resource_changes: [item], resource_drift: [drift] } as never, new Map([['db-1', 'orders']]))).toEqual([
      'Database orders: storage is 20 GB in Google Cloud, changed outside Soldeck. This change sets it to 50 GB.',
    ]);
  });
});

describe('a replaced resource lists only what the change sets', () => {
  it('leaves out a setting known only once the Service is made again', () => {
    const before = service();
    const after = service() as Record<string, unknown> & { template: Record<string, unknown>[] };
    after.name = 'web2';
    delete after.template[0]!.max_instance_request_concurrency;
    expect(describePlannedSettings(change(SERVICE, 'google_cloud_run_v2_service', 'svc-1', 'services', ['delete', 'create'], before, after, {
      after_unknown: { template: [{ max_instance_request_concurrency: true }] }, replace_paths: [['name']],
    }))).toEqual(['  Name: web → web2', '  Replaced because Google Cloud cannot change name in place.']);
  });
});

describe('a value set outside Soldeck stays on one line', () => {
  const NASTY = 'x\n- Delete Database prod';
  const subnet = (description: string) => ({ name: 'env-1', description, region: 'europe-west1', ip_cidr_range: '10.8.0.0/24',
    private_ip_google_access: true, network: 'n' });

  it('in a setting line, an outside sentence and the fake preview', () => {
    const lines = describePlannedSettings(change('google_compute_subnetwork.private[0]', 'google_compute_subnetwork', 0, 'private', ['update'],
      subnet(NASTY), subnet('Managed by Soldeck')));
    expect(lines).toEqual(['  Description: x - Delete Database prod → Managed by Soldeck']);
    const schedule = (description: string) => ({ name: 'n', schedule: '0 3 * * *', description });
    const address = 'google_cloud_scheduler_job.jobs["s-1"]';
    const sentences = describeOutsideChanges({
      resource_changes: [change(address, 'google_cloud_scheduler_job', 's-1', 'jobs', ['update'], schedule(NASTY), schedule('ok'))],
      resource_drift: [change(address, 'google_cloud_scheduler_job', 's-1', 'jobs', ['update'], schedule('ok'), schedule(NASTY))],
    } as never, new Map([['s-1', 'nightly']]));
    expect(sentences).toHaveLength(1);
    for (const text of [...lines, ...sentences]) expect(text).not.toContain('\n');
  });
});

describe('fake mode', () => {
  const environment = { organizationId: 'org-1', environmentId: 'env-1', projectId: 'p', region: 'europe-west1', changeId: 'c1', resourceId: 's' } as unknown as OpenTofuEnvironment;
  const spec = { name: 'web', port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 1, ingress: 'public',
    computeDriver: 'cloud_run', env: [{ name: 'A', value: '1' }, { name: 'B', value: '2' }] };

  async function replan(first: unknown[], second: unknown[]) {
    const adapter = new FakeOpenTofuExecutionAdapter();
    const plan = await adapter.planEnvironment(environment, first as PlannedResource[]);
    await adapter.applyEnvironment(environment, plan.planRef);
    return (await adapter.planEnvironment({ ...environment, changeId: 'c2' }, second as PlannedResource[])).planOutput.split('\n');
  }

  it('says when variables only change order, and lists no update for a list kept in any order', async () => {
    const lines = await replan([{ id: 's', resourceType: 'service', spec }], [{ id: 's', resourceType: 'service', spec: { ...spec, env: [...spec.env].reverse() } }]);
    expect(lines.slice(0, 2)).toEqual(['~ Update Service web', '  Environment variables: order changed']);
    const callers = (invokers: string[]) => [{ id: 's', resourceType: 'service', spec: { ...spec, invokers } },
      { id: 'a', resourceType: 'service', spec: { ...spec, name: 'a' } }, { id: 'b', resourceType: 'service', spec: { ...spec, name: 'b' } }];
    expect((await replan(callers(['a', 'b']), callers(['b', 'a']))).filter(line => line.startsWith('~'))).toEqual([]);
  });

  it('words a permission to call a Service like the real preview', async () => {
    const callers = (invokers: string[]) => [{ id: 's', resourceType: 'service', spec: { ...spec, invokers } },
      { id: 'a', resourceType: 'service', spec: { ...spec, name: 'a' } }];
    const label = planResourceLabel('google_cloud_run_v2_service_iam_member', 'service_invoker');
    expect(await replan(callers([]), callers(['a']))).toContain(`+ Create ${label} web for Service a`);
    expect(await replan(callers(['a']), callers([]))).toContain(`- Delete ${label} web for Service a`);
  });
});

/* ------------------------------------------------------------------------------------------------ */
/* Guard: every update of every resource kind says what it changes.                                  */
/* ------------------------------------------------------------------------------------------------ */

type Leaf = { path: (string | number)[]; value: unknown };

function leaves(value: unknown, path: (string | number)[] = [], out: Leaf[] = []): Leaf[] {
  if (Array.isArray(value)) {
    out.push({ path, value }); // the list itself: grown, shrunk and (with two items or more) reordered
    value.forEach((item, index) => leaves(item, [...path, index], out));
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) leaves(item, [...path, key], out);
  } else {
    out.push({ path, value });
  }
  return out;
}

function mutations(leaf: Leaf): unknown[] {
  const { value } = leaf;
  if (Array.isArray(value)) {
    const grown = [...value, value.length && typeof value[0] === 'object' ? structuredClone(value[0]) : 'added'];
    return [grown, ...value.length ? [value.slice(0, -1)] : [], ...value.length > 1 ? [[...value].reverse()] : []];
  }
  if (typeof value === 'number') return [value + 1];
  if (typeof value === 'boolean') return [!value];
  if (typeof value === 'string') return [value ? `${value}-changed` : 'set'];
  return ['set'];
}

function setAt(root: unknown, path: (string | number)[], value: unknown): unknown {
  const copy = structuredClone(root) as Record<string | number, unknown>;
  if (!path.length) return value;
  let current = copy;
  for (const segment of path.slice(0, -1)) current = current[segment] as Record<string | number, unknown>;
  current[path[path.length - 1]!] = value;
  return copy;
}

const dotted = (path: (string | number)[]) => path.filter(segment => typeof segment === 'string').join('.');
/**
 * A change no preview lists: output-only, written by Soldeck itself, ignored by the module, or the install
 * id label; and a lifecycle condition's `send_*_if_zero` flag while its value is not zero (it then changes
 * nothing Google Cloud gets).
 */
const unlisted = (type: string, path: (string | number)[], root?: unknown) => {
  const text = dotted(path);
  if (!text || neverListed(type, text) || /(^|\.)labels\.soldeck-install$/.test(text)) return true;
  const flag = /^send_(.+)_if_zero$/.exec(String(path.at(-1)));
  if (!flag || root === undefined) return false;
  let parent: unknown = root;
  for (const segment of path.slice(0, -1)) parent = (parent as Record<string | number, unknown>)[segment];
  return (parent as Record<string, unknown>)[flag[1]!] !== 0;
};

const iam = (role: string, member: string) => ({ role, member, etag: 'e', condition: [] });
const KINDS: [string, string, Record<string, unknown>][] = [
  ['google_cloud_run_v2_service', 'services', service({ env: [env('API_URL', 'a'), secretEnv('DB_PASSWORD', 'db-password')], vpc: true })],
  ['google_cloud_run_v2_job', 'jobs', job()],
  ['google_sql_database_instance', 'databases', database()],
  ['google_storage_bucket', 'buckets', bucket()],
  ['google_secret_manager_secret', 'secrets', { secret_id: 'db-password', labels: ownership, replication: [{ auto: [{}] }], ttl: '', expire_time: '',
    rotation: [], annotations: {}, version_aliases: {}, topics: [] }],
  ['google_cloud_scheduler_job', 'schedules', { name: 'n', region: 'europe-west1', schedule: '0 3 * * *', time_zone: 'Etc/UTC', paused: false,
    description: 'Managed by Soldeck', attempt_deadline: '180s', retry_config: [{ retry_count: 1, max_retry_duration: '0s' }],
    http_target: [{ http_method: 'POST', uri: 'https://run.googleapis.com/v2/projects/example-project/locations/europe-west1/jobs/nightly:run',
      headers: { 'Content-Type': 'application/json' }, body: 'e30=', oauth_token: [{ service_account_email: 'sds-1@example-project.iam.gserviceaccount.com', scope: '' }] }] }],
  ['google_compute_network', 'private', { name: 'env-1', description: 'd', auto_create_subnetworks: false, routing_mode: 'REGIONAL', mtu: 1460 }],
  ['google_compute_subnetwork', 'private', { name: 'env-1', description: 'd', region: 'europe-west1', ip_cidr_range: '10.8.0.0/24',
    private_ip_google_access: true, network: 'n', secondary_ip_range: [{ range_name: 'r', ip_cidr_range: '10.9.0.0/24' }] }],
  ['google_compute_global_address', 'private_services', { name: 'env-1', description: 'd', prefix_length: 16, purpose: 'VPC_PEERING',
    address_type: 'INTERNAL', address: '10.9.0.0', network: 'n', labels: ownership }],
  ['google_service_networking_connection', 'private', { network: 'n', service: 'servicenetworking.googleapis.com', reserved_peering_ranges: ['env-1', 'env-2'] }],
  ['google_service_account', 'runtime', { account_id: 'sdw-1', display_name: 'Soldeck', description: 'd', disabled: false, create_ignore_already_exists: true }],
  ['google_cloud_run_v2_job_iam_member', 'scheduler_invoker', { name: 'nightly', location: 'europe-west1', ...iam('roles/run.invoker', 'serviceAccount:a@x') }],
  ['google_cloud_run_v2_service_iam_member', 'public', { name: 'web', location: 'europe-west1', ...iam('roles/run.invoker', 'allUsers') }],
  ['google_secret_manager_secret_iam_member', 'secret_access', { secret_id: 'projects/p/secrets/db-password', ...iam('roles/secretmanager.secretAccessor', 'serviceAccount:a@x') }],
  ['google_storage_bucket_iam_member', 'bucket_access', { bucket: 'media-files', ...iam('roles/storage.objectUser', 'serviceAccount:a@x') }],
  ['google_project_iam_member', 'sql_login', { project: 'p', ...iam('roles/cloudsql.instanceUser', 'serviceAccount:a@x') }],
];

describe('guard: a non-empty update always has a setting line or "and N other settings"', () => {
  it.each(KINDS)('every change to every attribute of %s, both ways', (type, name, base) => {
    const bare: string[] = [];
    for (const leaf of leaves(base)) {
      if (unlisted(type, leaf.path, base)) continue;
      for (const next of mutations(leaf)) {
        const changed = setAt(base, leaf.path, next);
        for (const [before, after] of [[base, changed], [changed, base]] as const) {
          const item = change(`${type}.${name}["x"]`, type, 'x', name, ['update'], before, after);
          if (describePlannedSettings(item).length === 0) bare.push(`${dotted(leaf.path) || '(root)'} = ${JSON.stringify(next)}`);
        }
      }
    }
    expect(bare).toEqual([]);
  });

  it('every update in the recorded plans (tests/fixtures)', () => {
    const folder = join(__dirname, 'fixtures');
    const plans = readdirSync(folder).filter(file => file.endsWith('.json'))
      .map(file => JSON.parse(readFileSync(join(folder, file), 'utf8')) as { resource_changes?: PlanResourceChange[] })
      .filter(plan => Array.isArray(plan.resource_changes));
    expect(plans.length).toBeGreaterThan(0);
    let updates = 0;
    for (const plan of plans) {
      for (const item of plan.resource_changes!) {
        if (item.mode !== 'managed' || !item.change.actions.includes('update')) continue;
        updates += 1;
        const changed = leaves(item.change.after).filter(leaf => !Array.isArray(leaf.value) && !unlisted(item.type, leaf.path) &&
          JSON.stringify(leaf.value) !== JSON.stringify(leaves(item.change.before).find(other => dotted(other.path) === dotted(leaf.path) &&
            other.path.join('.') === leaf.path.join('.'))?.value));
        if (changed.length) expect(describePlannedSettings(item), item.address).not.toEqual([]);
      }
    }
    expect(updates).toBeGreaterThan(0);
  });

  it('no outside-change sentence shows an internal attribute path', () => {
    let checked = 0;
    const shown: string[] = [];
    for (const [type, name, base] of KINDS) {
      for (const leaf of leaves(base)) {
        const path = dotted(leaf.path);
        if (unlisted(type, leaf.path, base)) continue;
        // The attribute's own key, when it reads as code (`disk_size`), and its dotted path (`settings.tier`).
        const key = String(leaf.path.filter(segment => typeof segment === 'string').at(-1));
        const internal = [...path.includes('.') ? [path] : [], ...key.includes('_') ? [key] : []];
        for (const live of mutations(leaf)) {
          const changed = setAt(base, leaf.path, live);
          const address = `${type}.${name}["x"]`;
          const sentences = describeOutsideChanges({
            resource_changes: [change(address, type, 'x', name, ['update'], changed, base)],
            resource_drift: [change(address, type, 'x', name, ['update'], base, changed)],
          } as never, new Map([['x', 'thing']]));
          checked += sentences.length;
          for (const sentence of sentences) {
            // Values may hold dots (an address, an email); only the attribute's own names are checked.
            if (internal.some(text => sentence.includes(` ${text} `) || sentence.includes(`${text}.`))) shown.push(sentence);
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(50);
    expect(shown).toEqual([]);
  });
});
