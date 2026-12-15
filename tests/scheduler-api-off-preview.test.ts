// Waiting preview of a change to an existing Scheduler job while the Cloud Scheduler API is off.
//
// The fake `tofu plan` models OpenTofu with the Google provider: before planning it reads (refreshes)
// every resource it already manages, so with the Cloud Scheduler API off the read of the existing
// Scheduler job fails with the provider's error text for Google's 403 SERVICE_DISABLED answer.
// `-refresh=false` skips that read. A new Scheduler job is not read, so creating one plans fine.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PreviewOutdatedError, type OpenTofuEnvironment, type PlannedResource } from '../packages/core/src/managed-resources';
import { GcpOpenTofuStructuralAdapter } from '../apps/worker/src/opentofu-runner';
import { readArtifact, structuralPlanKey } from '../packages/gcp/src/structural-artifact-store';
import { InMemoryStructuralArtifactStore } from '../packages/gcp/src/fakes/structural-artifact-store';
import type { StateLocationResolver } from '../apps/worker/src/state-location';

const job: PlannedResource = { id: 'nightly', resourceType: 'job', spec: {
  name: 'nightly', computeDriver: 'cloud_run', command: [], args: [], cpuPreset: '1', memoryPreset: '512Mi', schedule: '0 3 * * *',
} };
const changed: PlannedResource = { ...job, spec: { ...job.spec, schedule: '0 4 * * *' } } as PlannedResource;
const environment: OpenTofuEnvironment = {
  organizationId: 'org-1', environmentId: 'env-1', projectId: 'example-project', region: 'us-central1',
  changeId: 'change-1', resourceId: 'nightly', appliedDatabaseWorkloads: [job],
};
const providerReadRefusal = 'Error: Error when reading or editing CloudSchedulerJob "projects/example-project/locations/us-central1/jobs/nightly": '
  + 'googleapi: Error 403: Cloud Scheduler API has not been used in project 123456789 before or it is disabled. Enable it by visiting '
  + 'https://console.developers.google.com/apis/api/cloudscheduler.googleapis.com/overview?project=123456789 then retry. '
  + 'Details: [ { "@type": "type.googleapis.com/google.rpc.ErrorInfo", "reason": "SERVICE_DISABLED" } ], accessNotConfigured';
const emptyShow = JSON.stringify({ format_version: '1.2', planned_values: { root_module: { resources: [] } } });
const summary = JSON.stringify({ type: 'change_summary', changes: { add: 0, change: 1, remove: 0 } });

let root: string;
beforeEach(async () => { root = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.tofu-api-off-')); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

function runner(store: InMemoryStructuralArtifactStore) {
  const api = { schedulerOn: false };
  const plans: string[][] = [];
  const stateLocation: StateLocationResolver = async () => ({ bucket: 'records', source: 'project', store });
  const checkApis = vi.fn(async (_project: string, apis: readonly string[]) => { api.schedulerOn = true; return [...apis]; });
  const listMissingApis = vi.fn(async () => (api.schedulerOn ? [] : ['cloudscheduler.googleapis.com']));
  const adapter = new GcpOpenTofuStructuralAdapter({
    stateLocation, workDirectory: root, accessToken: async () => 'user-token',
    describeCredentials: async () => ({ path: '/example/signed-in.json' }), checkApis, listMissingApis,
    execute: async (args: readonly string[], { cwd }: { cwd: string }) => {
      if (args[0] === 'init') await writeFile(join(cwd, '.terraform.lock.hcl'), 'pinned provider');
      if (args[0] === 'plan') {
        plans.push([...args]);
        if (!api.schedulerOn && !args.includes('-refresh=false')) throw new Error(providerReadRefusal);
        await writeFile(join(cwd, args.find(arg => arg.startsWith('-out='))!.slice(5)), 'saved plan');
        return summary;
      }
      if (args[0] === 'show') return emptyShow;
      return '';
    },
  });
  return { adapter, plans, checkApis, api };
}

describe('a waiting preview that changes an existing Scheduler job while the Cloud Scheduler API is off', () => {
  it('is made without reading, says so, and applying turns the API on first and checks the preview again', async () => {
    const store = new InMemoryStructuralArtifactStore();
    const { adapter, plans, checkApis } = runner(store);

    const plan = await adapter.planEnvironment({ ...environment, previewOnly: true, mayCreateRecordsBucket: false }, [changed]);
    expect(plans.at(-1)).toContain('-refresh=false');
    expect(plan.planOutput).toContain('When you apply this change, Soldeck turns on cloudscheduler.googleapis.com in example-project. It is off now.');
    expect(plan.planOutput).toContain('cloudscheduler.googleapis.com is off in example-project, so Soldeck could not read the current settings');
    expect(checkApis).not.toHaveBeenCalled();
    const metadata = JSON.parse((await readArtifact(store, `${structuralPlanKey(environment, plan.planRef)}/plan.json`))!.bytes.toString());
    expect(metadata.previewedWithoutReading).toEqual(['cloudscheduler.googleapis.com']);

    // Applied at once (younger than a minute): the API is turned on first and the preview is checked again anyway.
    const before = plans.length;
    await adapter.applyEnvironment(environment, plan.planRef);
    expect(checkApis).toHaveBeenCalledWith('example-project', ['cloudscheduler.googleapis.com'], 'user-token');
    expect(plans.slice(before).some(args => args.some(arg => arg.startsWith('-out=recheck')) && !args.includes('-refresh=false'))).toBe(true);
  });

  it('deleting another resource is previewed the same way: it plans the existing Scheduler job too', async () => {
    const store = new InMemoryStructuralArtifactStore();
    const { adapter, plans } = runner(store);
    const bucket: PlannedResource = { id: 'uploads', resourceType: 'bucket', spec: { name: 'uploads-a1b2', storageClass: 'STANDARD', boundWorkloads: [] } } as PlannedResource;
    const plan = await adapter.planEnvironment({ ...environment, action: 'destroy', resourceId: 'uploads', appliedDatabaseWorkloads: [job, bucket],
      previewOnly: true, mayCreateRecordsBucket: false }, [job]);
    expect(plans.at(-1)).toContain('-refresh=false');
    expect(plan.planOutput).toContain('cloudscheduler.googleapis.com is off in example-project, so Soldeck could not read the current settings');
  });

  it('a preview that adds a new schedule still reads everything (nothing to read is off)', async () => {
    const store = new InMemoryStructuralArtifactStore();
    const { adapter, plans } = runner(store);
    const unscheduled = { ...job, spec: { ...job.spec, schedule: undefined } } as PlannedResource;
    await adapter.planEnvironment({ ...environment, appliedDatabaseWorkloads: [unscheduled], previewOnly: true, mayCreateRecordsBucket: false }, [job])
      .catch(() => undefined);
    expect(plans.at(-1)).not.toContain('-refresh=false');
  });
});

// A preview made without reading plans from OpenTofu's stored state, not only for the resource whose
// API is off. The module ignores what Soldeck writes outside OpenTofu (`ignore_changes`: a Job's or
// Service's image, a Service's traffic, a Database's activation policy and labels), so OpenTofu plans
// the value it has as "before": the stored one, from Soldeck's last structural apply. A Job deployed
// to since then would be updated with its old image. At apply, after the APIs are on, the plan made
// with reading must therefore match the saved one exactly, those attributes included.
describe('applying a preview made without reading', () => {
  const PLACEHOLDER = 'us-docker.pkg.dev/cloudrun/container/job:latest';
  const DEPLOYED = 'us-central1-docker.pkg.dev/example-project/soldeck/nightly@sha256:' + 'a'.repeat(64);
  const cloudRunJob = (image: string, retries: number) => ({
    name: 'nightly', location: 'us-central1', etag: '"e"',
    template: [{ task_count: 1, template: [{ max_retries: retries, timeout: '600s',
      containers: [{ image, env: [], resources: [{ limits: { cpu: '1', memory: '512Mi' } }] }] }] }],
  });
  const jobView = (image: string) => ({
    format_version: '1.2', planned_values: { root_module: { resources: [] } },
    resource_changes: [{
      address: 'google_cloud_run_v2_job.jobs["nightly"]', mode: 'managed', type: 'google_cloud_run_v2_job', name: 'jobs', index: 'nightly',
      change: { actions: ['update'], before: cloudRunJob(image, 3), after: cloudRunJob(image, 5), after_unknown: {} },
    }],
  });
  const sqlInstance = (policy: string, tier: string) => ({ name: 'main', settings: [{ tier, activation_policy: policy, disk_size: 10 }] });
  const databaseView = (policy: string) => ({
    format_version: '1.2', planned_values: { root_module: { resources: [{ address: 'google_sql_database_instance.databases["main"]',
      mode: 'managed', type: 'google_sql_database_instance', name: 'databases', index: 'main', values: sqlInstance(policy, 'db-g1-small') }] } },
    resource_changes: [{
      address: 'google_sql_database_instance.databases["main"]', mode: 'managed', type: 'google_sql_database_instance', name: 'databases', index: 'main',
      change: { actions: ['update'], before: sqlInstance(policy, 'db-f1-micro'), after: sqlInstance(policy, 'db-g1-small'), after_unknown: {} },
    }],
  });

  /** `saved`: the view of the preview (stored state); `read`: the view of the plan made with reading at apply. */
  function adapterFor(store: InMemoryStructuralArtifactStore, saved: unknown, read: unknown, offApi: string) {
    const api = { on: false };
    const commands: string[][] = [];
    const stateLocation: StateLocationResolver = async () => ({ bucket: 'records', source: 'project', store });
    const checkApis = vi.fn(async (_project: string, apis: readonly string[]) => { api.on = true; return [...apis]; });
    const listMissingApis = vi.fn(async () => (api.on ? [] : [offApi]));
    const adapter = new GcpOpenTofuStructuralAdapter({
      stateLocation, workDirectory: root, accessToken: async () => 'user-token',
      describeCredentials: async () => ({ path: '/example/signed-in.json' }), checkApis, listMissingApis,
      execute: async (args: readonly string[], { cwd }: { cwd: string }) => {
        commands.push([...args]);
        if (args[0] === 'init') await writeFile(join(cwd, '.terraform.lock.hcl'), 'pinned provider');
        if (args[0] === 'plan') {
          if (!api.on && !args.includes('-refresh=false')) throw new Error(providerReadRefusal);
          await writeFile(join(cwd, args.find(arg => arg.startsWith('-out='))!.slice(5)), 'saved plan');
          return summary;
        }
        if (args[0] === 'show') return JSON.stringify(args.at(-1)!.startsWith('recheck') ? read : saved);
        return '';
      },
    });
    return { adapter, commands, checkApis };
  }

  it('is not applied when the image Soldeck deployed since differs from the stored one: a new preview is made', async () => {
    const store = new InMemoryStructuralArtifactStore();
    const { adapter, commands, checkApis } = adapterFor(store, jobView(PLACEHOLDER), jobView(DEPLOYED), 'cloudscheduler.googleapis.com');
    const changedRetries = { ...job, spec: { ...job.spec, maxRetries: 5 } } as PlannedResource;
    const plan = await adapter.planEnvironment({ ...environment, previewOnly: true, mayCreateRecordsBucket: false }, [changedRetries]);
    expect(commands.filter(args => args[0] === 'plan').at(-1)).toContain('-refresh=false');

    const error = await adapter.applyEnvironment(environment, plan.planRef).catch(caught => caught);
    expect(error).toBeInstanceOf(PreviewOutdatedError);
    expect(error.message).toBe('The preview was made without reading the current settings, because cloudscheduler.googleapis.com was off. ' +
      'Soldeck turned it on, as the preview said, and read the current settings: Job nightly differs from what the preview showed. ' +
      'Nothing else was applied. Soldeck makes a new preview of the change; review it again.');
    expect(checkApis).toHaveBeenCalledTimes(1);
    expect(commands.some(args => args[0] === 'apply')).toBe(false);
  });

  it('is not applied to a database stopped since Soldeck\'s last apply (its activation policy differs)', async () => {
    const store = new InMemoryStructuralArtifactStore();
    const database: PlannedResource = { id: 'main', resourceType: 'database', spec: { name: 'main', postgresVersion: 'POSTGRES_16',
      tierPreset: 'small', storageGb: 10, privateNetworking: true, boundWorkloads: [] } } as PlannedResource;
    const { adapter, commands } = adapterFor(store, databaseView('ALWAYS'), databaseView('NEVER'), 'sqladmin.googleapis.com');
    const target = { ...environment, resourceId: 'main', appliedDatabaseWorkloads: [database] };
    const plan = await adapter.planEnvironment({ ...target, previewOnly: true, mayCreateRecordsBucket: false },
      [{ ...database, spec: { ...database.spec, tierPreset: 'medium' } } as PlannedResource]);
    await expect(adapter.applyEnvironment(target, plan.planRef)).rejects.toThrow('Database main differs from what the preview showed.');
    expect(commands.some(args => args[0] === 'apply')).toBe(false);
  });

  it('is applied when the plan made with reading is exactly the saved one', async () => {
    const store = new InMemoryStructuralArtifactStore();
    const { adapter, commands } = adapterFor(store, jobView(DEPLOYED), jobView(DEPLOYED), 'cloudscheduler.googleapis.com');
    const plan = await adapter.planEnvironment({ ...environment, previewOnly: true, mayCreateRecordsBucket: false },
      [{ ...job, spec: { ...job.spec, maxRetries: 5 } } as PlannedResource]);
    await adapter.applyEnvironment(environment, plan.planRef);
    expect(commands.some(args => args[0] === 'apply')).toBe(true);
  });
});
