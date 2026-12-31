/**
 * A resource Google made while OpenTofu's records lost it (apps/worker/src/opentofu-lost-creates.ts).
 *
 * The Google provider forgets a resource whose create operation it could not follow (it clears the ID
 * when waiting for the operation fails or times out), while Google goes on to make it. Soldeck then
 * looks the name up in Google and takes the resource into the records when it is provably this
 * environment's, so the change can finish, a retry does not fail with "already exists", and deleting
 * it in Soldeck deletes it in Google.
 *
 * The fake OpenTofu below answers as OpenTofu 1.13.9 with provider 7.21.0 did against a real bucket
 * (measured for this test): a plan with an `import` block shows the resource as Google has it in
 * `change.before`, with `change.importing.id`; on import `labels` is empty and `effective_labels`
 * holds every label (for Cloud SQL `settings[0].user_labels` holds them); a name Google does not have
 * fails that plan with "Cannot import non-existent remote object". The Cloud SQL error is the
 * provider's text when waiting for the create operation times out.
 *
 * Labels never prove on their own that the apply made a resource: Cloud SQL copies the source's user
 * labels to every clone (packages/gcp/src/gcp-cloud-sql-operations.ts removes them from Soldeck's own
 * clones for that reason). Google's creation time must fall inside the time the apply ran. Creation
 * times are shaped as Google gives them: Cloud Storage `time_created` and Cloud Run / Secret Manager
 * `create_time` in the import plan (RFC 3339), Cloud SQL `createTime` from `instances.get` (the
 * provider does not show it), Compute `creation_timestamp`.
 */
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { OpenTofuEnvironment, PlannedResource } from '../packages/core/src/managed-resources';
import { GcpOpenTofuStructuralAdapter } from '../apps/worker/src/opentofu-runner';
import {
  adoptLostCreates, attemptedNames, describeLostCreates, refusedAsExisting, type LostCreateContext,
} from '../apps/worker/src/opentofu-lost-creates';
import { OpenTofuCommandError } from '../apps/worker/src/structural-transient-retry';
import { InMemoryStructuralArtifactStore } from '../packages/gcp/src/fakes/structural-artifact-store';
import { artifactJson, readArtifact } from '../packages/gcp/src/structural-artifact-store';

const environment: OpenTofuEnvironment = {
  organizationId: 'org-1', environmentId: 'env-1', projectId: 'example-project', region: 'us-central1',
  changeId: 'change-1', resourceId: 'db',
};
const ours = { 'managed-by': 'soldeck', 'soldeck-org': 'org-1', 'soldeck-env': 'env-1' };
const INSTALL = '11111111-2222-3333-4444-555555555555';
/** The apply ran from 10:00 to 10:45 on this day; Google's times are compared with that. */
const START = Date.parse('2026-12-01T10:00:00.000Z');
const END = Date.parse('2026-12-01T10:45:00.000Z');
const during = '2026-12-01T10:12:30.123456Z';
const window = { notBefore: START, notAfter: END, refusedAsExisting: false };
const context = (overrides: Partial<LostCreateContext> = {}): LostCreateContext => ({
  projectId: 'example-project', region: 'us-central1', environmentId: 'env-1', installId: INSTALL,
  window: () => window, describe: change => `create ${String(change.change.after?.name ?? change.change.after?.account_id)}`,
  readCreationTime: async () => during, now: () => END + 60_000, ...overrides,
});
const database: PlannedResource = { id: 'db', resourceType: 'database', spec: {
  name: 'orders', postgresVersion: 'POSTGRES_16', tierPreset: 'small', storageGb: 10, deletionProtection: true,
  privateNetworking: true, boundWorkloads: [],
} };
const address = 'google_sql_database_instance.databases["db"]';
const bucketAddress = 'google_storage_bucket.buckets["media"]';
const RECORDS = 'soldeck/org-1/env-1/default.tfstate';
/** The import block file, written and removed as the runner does it. */
const block = (cwd: string, file = join(cwd, 'soldeck-lost-create.tf')) =>
  ({ write: (text: string) => writeFile(file, text), remove: () => rm(file, { force: true }) });

const createDatabase = {
  address, mode: 'managed', type: 'google_sql_database_instance',
  change: { actions: ['create'], after: { name: 'orders', region: 'us-central1', deletion_protection: true,
    settings: [{ tier: 'db-g1-small', user_labels: { ...ours, 'soldeck-install': INSTALL } }] } },
};
const createBucket = {
  address: bucketAddress, mode: 'managed', type: 'google_storage_bucket',
  change: { actions: ['create'], after: { name: 'example-media', location: 'US-CENTRAL1', labels: ours } },
};

function notThere() {
  const detail = 'Error: Cannot import non-existent remote object While attempting to import an existing object to '
    + `"${address}", the provider detected that no object exists with the given id or identity.`;
  return new OpenTofuCommandError(`OpenTofu plan failed: ${detail}`, detail);
}

/** A fake `run` over a fake Google that holds `google` (by import ID): what each import plan shows. */
function fakeRun(cwd: string, google: Record<string, Record<string, unknown>>) {
  const calls: string[][] = [];
  const blocks: string[] = [];
  let imported: { address: string; id: string } | null = null;
  const run = vi.fn(async (args: readonly string[]) => {
    calls.push([...args]);
    if (args[0] === 'plan') {
      const block = await readFile(join(cwd, 'soldeck-lost-create.tf'), 'utf8');
      blocks.push(block);
      const [, to, id] = /to = (\S+)\n {2}id = "([^"]+)"/.exec(block)!;
      if (!google[id!]) throw notThere();
      imported = { address: to!, id: id! };
      return '';
    }
    if (args[0] === 'show') {
      return JSON.stringify({ format_version: '1.2', planned_values: {}, resource_changes: [{
        address: imported!.address, mode: 'managed', type: imported!.address.split('.')[0],
        change: { actions: ['update'], importing: { id: imported!.id }, before: google[imported!.id], after: {} },
      }] });
    }
    return '';
  });
  return { run, calls, blocks };
}

describe('looking a lost create up in Google', () => {
  it('takes a database that carries this environment\'s labels and was made while the apply ran into the records, and only that one', async () => {
    const cwd = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.lost-create-test-'));
    try {
      const { run, calls, blocks } = fakeRun(cwd, {
        'projects/example-project/instances/orders': { name: 'orders', settings: [{ user_labels: { ...ours, 'soldeck-install': INSTALL } }] },
        // The bucket is there too, but labelled for another environment.
        'example-project/example-media': { name: 'example-media', labels: {}, effective_labels: { ...ours, 'soldeck-env': 'env-2' }, time_created: during },
      });
      const view = { format_version: '1.2', planned_values: {}, resource_changes: [createDatabase, createBucket] };
      const read = vi.fn(async () => during);
      const found = await adoptLostCreates(run, block(cwd), view, context({ readCreationTime: read }));
      expect(found).toEqual({ adopted: ['create orders'], foreign: ['create example-media'], unproven: [], unchecked: [] });
      expect(read).toHaveBeenCalledWith('sql_instance', 'example-project', 'orders');
      expect(blocks[0]).toBe(`import {\n  to = ${address}\n  id = "projects/example-project/instances/orders"\n}\n`);
      expect(calls.filter(args => args[0] === 'import')).toEqual([
        ['import', '-input=false', '-lock-timeout=60s', address, 'projects/example-project/instances/orders'],
      ]);
      expect(calls[0]).toContain(`-target=${address}`);
      // The import block never stays in the folder.
      expect(existsSync(join(cwd, 'soldeck-lost-create.tf'))).toBe(false);
      expect(describeLostCreates(found).join(' ')).toBe('Google Cloud had already made orders during the change that did not finish, '
        + 'though OpenTofu had not recorded it; Soldeck took it into the records. '
        + 'Google Cloud already has example-media under that name, and it was not made by this environment. '
        + 'Soldeck left it alone. Choose another name, or delete or import that resource in Google Cloud first.');
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  it('reads a bucket\'s labels where the provider puts them on import (effective_labels), and leaves a name Google does not have alone', async () => {
    const cwd = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.lost-create-test-'));
    try {
      const { run, calls } = fakeRun(cwd, {
        'example-project/example-media': { name: 'example-media', labels: {}, effective_labels: { ...ours, 'goog-terraform-provisioned': 'true' }, time_created: during },
      });
      const view = { format_version: '1.2', planned_values: {}, resource_changes: [createDatabase, createBucket] };
      const found = await adoptLostCreates(run, block(cwd), view, context({ describe: change => String(change.change.after?.name) }));
      expect(found).toEqual({ adopted: ['example-media'], foreign: [], unproven: [], unchecked: [] });
      expect(calls.filter(args => args[0] === 'import').map(args => args[3])).toEqual([bucketAddress]);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

/**
 * Copies keep labels. A database cloned by hand (`gcloud sql instances clone orders orders-copy`, or
 * the console) carries every label of its source, `soldeck-install` included; a Cloud Run service made
 * again from an exported file keeps its labels too. None of them may be taken into the records.
 */
describe('a resource with this environment\'s labels that the apply did not make', () => {
  const cloneOf = (createTime: string) => ({
    // As Google has it: a clone with another machine size, version and disk than the form asked for.
    name: 'orders', database_version: 'POSTGRES_14',
    settings: [{ tier: 'db-custom-8-32768', disk_size: 500, user_labels: { ...ours, 'soldeck-install': INSTALL } }],
    createTime,
  });
  const look = async (live: Record<string, unknown>, overrides: Partial<LostCreateContext> = {}, change: object = createDatabase) => {
    const cwd = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.lost-create-test-'));
    try {
      const after = (change as { change: { after: { name?: string; account_id?: string } } }).change.after;
      const id = (change as { type: string }).type === 'google_service_account'
        ? `projects/example-project/serviceAccounts/${after.account_id}@example-project.iam.gserviceaccount.com`
        : (change as { type: string }).type === 'google_storage_bucket' ? `example-project/${after.name}`
          : (change as { type: string }).type === 'google_pubsub_topic' ? `projects/example-project/topics/${after.name}`
            : `projects/example-project/instances/${after.name}`;
      const { run, calls } = fakeRun(cwd, { [id]: live });
      const found = await adoptLostCreates(run, block(cwd),
        { format_version: '1.2', planned_values: {}, resource_changes: [change] } as never,
        context({ readCreationTime: async () => (live.createTime as string | undefined) ?? null, ...overrides }));
      return { found, imports: calls.filter(args => args[0] === 'import') };
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  };

  it('leaves a clone made two years before the change alone, and says why', async () => {
    const { found, imports } = await look(cloneOf('2024-11-03T08:00:00.000Z'));
    expect(imports).toEqual([]);
    expect(found).toEqual({ adopted: [], foreign: [], unproven: ['create orders'], unchecked: [] });
    expect(describeLostCreates(found).join(' ')).toBe('Google Cloud has orders with this environment\'s labels, but Soldeck cannot prove that the change made it: '
      + 'it was made before the change started or after it ended, Google refused the change because the name was taken, or Google gives no creation time for it. '
      + 'It may be a copy (a copy keeps the labels of what it was copied from). '
      + 'Soldeck left it alone. Choose another name, or delete or import that resource in Google Cloud first.');
  });

  it('leaves a clone made after the change ended alone', async () => {
    const { found, imports } = await look(cloneOf('2026-12-02T09:00:00.000Z'));
    expect(imports).toEqual([]);
    expect(found.unproven).toEqual(['create orders']);
  });

  it('leaves a clone made one second before the change started alone', async () => {
    const { found } = await look(cloneOf(new Date(START - 1000).toISOString()));
    expect(found.unproven).toEqual(['create orders']);
  });

  it('leaves a resource alone when Google refused the change\'s first try because the name was taken, whenever it was made', async () => {
    const { found, imports } = await look(cloneOf(during), { window: () => ({ ...window, refusedAsExisting: true }) });
    expect(imports).toEqual([]);
    expect(found.unproven).toEqual(['create orders']);
  });

  it('leaves it alone when the time the apply started is not known (an older checkpoint)', async () => {
    const { found } = await look(cloneOf(during), { window: () => ({ ...window, notBefore: null }) });
    expect(found.unproven).toEqual(['create orders']);
  });

  it('leaves it alone when Soldeck cannot read when Google made it', async () => {
    const { found } = await look(cloneOf(during), { readCreationTime: undefined });
    expect(found.unproven).toEqual(['create orders']);
    const failing = await look(cloneOf(during), { readCreationTime: async () => { throw new Error('HTTP 503'); } });
    expect(failing.found.unchecked).toEqual(['create orders']);
  });

  it('a resource labelled for another install is another install\'s, though its environment labels match (the shared ownership rule)', async () => {
    const live = { ...cloneOf(during), settings: [{ user_labels: { ...ours, 'soldeck-install': '99999999-2222-3333-4444-555555555555' } }] };
    const { found, imports } = await look(live);
    expect(imports).toEqual([]);
    expect(found.foreign).toEqual(['create orders']);
  });

  it('a resource without the install label the create set is not the apply\'s', async () => {
    const { found } = await look({ ...cloneOf(during), settings: [{ user_labels: { ...ours } }] });
    expect(found.foreign).toEqual(['create orders']);
  });

  it('a bucket copied with the labels but made before the change is left alone', async () => {
    const { found } = await look({ name: 'example-media', labels: {}, effective_labels: { ...ours }, time_created: '2025-06-01T00:00:00.000Z' },
      {}, createBucket);
    expect(found.unproven).toEqual(['create example-media']);
  });

  it('a service account is never taken over: Google gives no creation time for it', async () => {
    const description = 'managed-by=soldeck, soldeck-org=org-1, soldeck-env=env-1, workload=web';
    const create = { address: 'google_service_account.workloads["web"]', mode: 'managed', type: 'google_service_account',
      change: { actions: ['create'], after: { account_id: 'soldeck-web-1234', description } } };
    const { found, imports } = await look({ account_id: 'soldeck-web-1234', description, unique_id: '1' }, {}, create);
    expect(imports).toEqual([]);
    expect(found.unproven).toEqual(['create soldeck-web-1234']);
  });

  it('a topic is looked up and named, never taken over: Google gives no creation time for it', async () => {
    const create = { address: 'google_pubsub_topic.topics["orders"]', mode: 'managed', type: 'google_pubsub_topic',
      change: { actions: ['create'], after: { name: 'orders', labels: { ...ours, 'soldeck-install': INSTALL } } } };
    const mine = await look({ name: 'orders', labels: {}, effective_labels: { ...ours, 'soldeck-install': INSTALL } }, {}, create);
    expect(mine.imports).toEqual([]);
    expect(mine.found.unproven).toEqual(['create orders']);
    const other = await look({ name: 'orders', labels: {}, effective_labels: { ...ours, 'soldeck-env': 'env-2' } }, {}, create);
    expect(other.found.foreign).toEqual(['create orders']);
  });

  it('a deletion says the resource it left alone stays in Google Cloud', () => {
    expect(describeLostCreates({ adopted: [], foreign: [], unproven: ['Database orders'], unchecked: [] }, true).join(' '))
      .toContain('Soldeck left it alone: it stays in Google Cloud after this deletion.');
  });
});

describe('when the applies that did not finish ran', () => {
  it('gives each name the window of its own resource\'s applies, and no proof without one', () => {
    const names = attemptedNames([{ id: 'db', spec: { name: 'orders', readReplicas: [{ name: 'orders-r1' }] } }, { id: 'other', spec: { name: 'logs' } }], [], [
      { resourceId: 'db', startedAt: '2026-12-01T10:00:00.000Z', endedAt: '2026-12-01T10:45:00.000Z', errorMessage: 'Error waiting for Create Instance: timeout' },
      { resourceId: 'db', startedAt: '2026-12-02T10:00:00.000Z', endedAt: '2026-12-02T10:05:00.000Z',
        errorMessage: 'Error: Error, failed to create instance orders: googleapi: Error 409: The Cloud SQL instance already exists., instanceAlreadyExists' },
    ]);
    // The second try was refused as "already exists" because the first one had made it: only the first try counts.
    expect(names.get('orders')).toEqual({ notBefore: START, notAfter: Date.parse('2026-12-02T10:05:00.000Z'), refusedAsExisting: false });
    expect(names.get('orders-r1')?.notBefore).toBe(START);
    expect(names.get('logs')).toEqual({ notBefore: null, notAfter: null, refusedAsExisting: false });
  });

  it('a first try that Google refused because the name was taken made nothing', () => {
    const names = attemptedNames([{ id: 'db', spec: { name: 'orders-copy' } }], [], [{ resourceId: 'db', startedAt: '2026-12-01T10:00:00.000Z',
      endedAt: '2026-12-01T10:01:00.000Z', errorMessage: 'Error: Error, failed to create instance orders-copy: googleapi: Error 409: The Cloud SQL instance already exists., instanceAlreadyExists' }]);
    expect(names.get('orders-copy')?.refusedAsExisting).toBe(true);
    expect(refusedAsExisting('Error: failed to create instance orders-copy-2: already exists', 'orders-copy')).toBe(false);
  });
});

/**
 * A fake OpenTofu over a fake Google that holds the database `orders` with this environment's labels,
 * made by a create whose operation the provider could not follow. The records hold nothing.
 */
async function fakeTofu(store: InMemoryStructuralArtifactStore) {
  const google = { name: 'orders', region: 'us-central1', project: 'example-project', deletion_protection: true,
    settings: [{ tier: 'db-g1-small', disk_size: 10, deletion_protection_enabled: true, user_labels: { ...ours } }] };
  let recorded = false;
  const varsSeen: { out: string; hasDatabase: boolean }[] = [];
  const views = new Map<string, unknown>();
  const instance = { address, mode: 'managed', type: 'google_sql_database_instance', name: 'databases', index: 'db', values: google };
  const stateView = () => ({ format_version: '1.2', values: { root_module: { resources: recorded ? [instance] : [] } } });
  const execute = vi.fn(async (args: readonly string[], { cwd }: { cwd: string }) => {
    if (args[0] === 'plan') {
      const out = args.find(arg => arg.startsWith('-out='))!.slice(5);
      await writeFile(join(cwd, out), 'binary plan');
      if (existsSync(join(cwd, 'soldeck-lost-create.tf'))) {
        views.set(out, { format_version: '1.2', planned_values: {}, resource_changes: [{
          ...instance, change: { actions: ['no-op'], importing: { id: 'projects/example-project/instances/orders' }, before: google, after: google } }] });
        return '';
      }
      const vars = JSON.parse(await readFile(join(cwd, 'terraform.tfvars.json'), 'utf8')) as { databases?: Record<string, unknown> };
      const hasDatabase = Object.keys(vars.databases ?? {}).length > 0;
      varsSeen.push({ out, hasDatabase });
      const action = hasDatabase && !recorded ? 'create' : !hasDatabase && recorded ? 'delete' : null;
      views.set(out, {
        format_version: '1.2',
        planned_values: { root_module: { resources: hasDatabase ? [{ ...instance, values: google }] : [] } },
        prior_state: stateView(),
        resource_changes: action ? [{ ...instance, change: {
          actions: [action], before: action === 'delete' ? google : null, after: action === 'create' ? google : null,
        } }] : [],
      });
      return [
        ...action ? [JSON.stringify({ type: 'planned_change', change: { action, resource: { resource_key: 'db', resource_type: 'google_sql_database_instance', resource_name: 'databases' } } })] : [],
        JSON.stringify({ type: 'change_summary', changes: { add: action === 'create' ? 1 : 0, change: 0, remove: action === 'delete' ? 1 : 0 } }),
      ].join('\n');
    }
    if (args[0] === 'show') return JSON.stringify(args[2] ? views.get(args[2]) : stateView());
    if (args[0] === 'import') {
      // `tofu import` writes the records.
      recorded = true;
      const previous = await readArtifact(store, RECORDS);
      const serial = previous ? JSON.parse(previous.bytes.toString()).serial + 1 : 1;
      await store.put(RECORDS, artifactJson({ lineage: 'original', serial }), previous?.generation ?? '0');
      return '';
    }
    if (args[0] === 'apply') {
      const detail = `Error: Error waiting for Create Instance: timeout while waiting for state to become 'DONE' (last state: 'RUNNING', timeout: 40m0s) with ${address}`;
      throw new OpenTofuCommandError(`OpenTofu apply failed: ${detail}`, detail);
    }
    return '';
  });
  return { execute, varsSeen, isRecorded: () => recorded };
}

/** When Google made the database in `fakeTofu` (null: now, i.e. while the apply that just ran). */
let createdAt: string | null = null;

async function withAdapter(test: (fixture: { adapter: GcpOpenTofuStructuralAdapter; store: InMemoryStructuralArtifactStore } & Awaited<ReturnType<typeof fakeTofu>>) => Promise<void>) {
  const root = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.lost-create-test-'));
  const store = new InMemoryStructuralArtifactStore();
  await store.putImmutable(RECORDS, artifactJson({ lineage: 'original', serial: 1 }));
  const tofu = await fakeTofu(store);
  createdAt = null;
  // Cloud SQL `instances.get` answers `createTime` (RFC 3339); the provider does not show it.
  const readCreationTime = vi.fn(async () => createdAt ?? new Date().toISOString());
  const adapter = new GcpOpenTofuStructuralAdapter({
    stateBucket: 'state', artifactStore: store, workDirectory: root, execute: tofu.execute, accessToken: async () => 'token',
    reconcileRuntimeIam: async () => {}, readCreationTime,
  });
  try {
    await test({ adapter, store, ...tofu });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
/** The earlier apply that did not finish: it ran from two hours ago until an hour ago, and timed out. */
const earlierTry = [{ resourceId: 'db', startedAt: hoursAgo(2), endedAt: hoursAgo(1),
  errorMessage: "Error waiting for Create Instance: timeout while waiting for state to become 'DONE'" }];

describe('a database whose create Google carried on with after the provider stopped waiting', () => {
  it('is taken into the records when the apply fails, and the change finishes instead of waiting for a decision', () => withAdapter(async ({ adapter, execute, isRecorded }) => {
    const { planRef } = await adapter.planEnvironment(environment, [database]);
    await expect(adapter.applyEnvironment(environment, planRef)).resolves.toEqual({ nativeName: 'orders' });
    expect(isRecorded()).toBe(true);
    expect(execute.mock.calls.filter(([args]) => args[0] === 'import').map(([args]) => args.slice(-2)))
      .toEqual([[address, 'projects/example-project/instances/orders']]);
  }));

  it('a retry after an earlier unfinished apply takes it into the records first, so it is not created twice', () => withAdapter(async ({ adapter, isRecorded }) => {
    createdAt = hoursAgo(1.5);
    const plan = await adapter.planEnvironment({ ...environment, appliedDatabaseWorkloads: [], attemptedSpecs: [database], attemptWindows: earlierTry }, [database]);
    expect(isRecorded()).toBe(true);
    expect(plan.planOutput).toContain('Google Cloud had already made Database orders during the change that did not finish, though OpenTofu had not recorded it; Soldeck took it into the records.');
    expect(plan.diffSummary).toEqual({ toAdd: 0, toChange: 0, toDestroy: 0 });
  }));

  it('a new database costs no lookup', () => withAdapter(async ({ adapter, execute }) => {
    await adapter.planEnvironment({ ...environment, appliedDatabaseWorkloads: [], attemptedSpecs: [] }, [database]);
    expect(execute.mock.calls.filter(([args]) => args[0] === 'import' || args.some(arg => arg.startsWith('-target=')))).toEqual([]);
  }));

  it('deleting it in Soldeck takes it into the records first, so the deletion reaches Google', () => withAdapter(async ({ adapter, varsSeen, isRecorded }) => {
    createdAt = hoursAgo(1.5);
    const plan = await adapter.planEnvironment({
      ...environment, action: 'destroy', appliedDatabaseWorkloads: [], attemptedSpecs: [database], attemptWindows: earlierTry,
      databaseDeletions: [{ instanceName: 'orders', backup: { mode: 'none' } }],
    }, []);
    expect(isRecorded()).toBe(true);
    // Looked up with the settings its unfinished apply tried; the plan itself is made without it.
    expect(varsSeen).toEqual([{ out: 'lost-before-delete.tfplan', hasDatabase: true }, { out: 'approved.tfplan', hasDatabase: false }]);
    expect(plan.diffSummary).toEqual({ toAdd: 0, toChange: 0, toDestroy: 1 });
    expect(plan.planOutput).toContain('- Delete Database orders');
    expect(plan.planOutput).toContain('orders was created by a change that did not finish, with deletion protection on.');
  }));
});

/**
 * The same flows with a database Google holds under that name that the change did not make: a clone
 * of a managed database made by hand two years ago, which carries every label of its source.
 */
describe('a clone with the same name and labels', () => {
  it('is not taken into the records after a failed apply: the change waits, and says Soldeck left it alone', () => withAdapter(async ({ adapter, execute, isRecorded }) => {
    createdAt = '2024-11-03T08:00:00.000Z';
    const { planRef } = await adapter.planEnvironment(environment, [database]);
    const failure = await adapter.applyEnvironment(environment, planRef).then(() => null, error => error as Error);
    expect(failure?.message).toContain('Soldeck cannot prove that the change made it');
    expect(isRecorded()).toBe(false);
    expect(execute.mock.calls.filter(([args]) => args[0] === 'import')).toEqual([]);
  }));

  it('a retry stops with what Soldeck found, and takes nothing over', () => withAdapter(async ({ adapter, isRecorded }) => {
    createdAt = '2024-11-03T08:00:00.000Z';
    await expect(adapter.planEnvironment({ ...environment, appliedDatabaseWorkloads: [], attemptedSpecs: [database], attemptWindows: earlierTry }, [database]))
      .rejects.toThrow('Google Cloud has Database orders with this environment\'s labels, but Soldeck cannot prove that the change made it');
    expect(isRecorded()).toBe(false);
  }));

  it('a clone made after the failed try ended is not taken over either', () => withAdapter(async ({ adapter, isRecorded }) => {
    createdAt = hoursAgo(0.5);
    await expect(adapter.planEnvironment({ ...environment, appliedDatabaseWorkloads: [], attemptedSpecs: [database], attemptWindows: earlierTry }, [database]))
      .rejects.toThrow('Soldeck cannot prove that the change made it');
    expect(isRecorded()).toBe(false);
  }));

  it('deleting the failed entry in Soldeck deletes nothing in Google, lifts no protection, and says the clone stays', () => withAdapter(async ({ adapter, isRecorded }) => {
    createdAt = '2024-11-03T08:00:00.000Z';
    const plan = await adapter.planEnvironment({
      ...environment, action: 'destroy', appliedDatabaseWorkloads: [], attemptedSpecs: [database], attemptWindows: earlierTry,
      databaseDeletions: [{ instanceName: 'orders', backup: { mode: 'none' } }],
    }, []);
    expect(isRecorded()).toBe(false);
    expect(plan.diffSummary).toEqual({ toAdd: 0, toChange: 0, toDestroy: 0 });
    expect(plan.planOutput).not.toContain('- Delete Database orders');
    expect(plan.planOutput).not.toContain('with deletion protection on');
    expect(plan.planOutput).toContain('Soldeck left it alone: it stays in Google Cloud after this deletion.');
  }));

  it('without a record of when the earlier try ran, nothing is taken over', () => withAdapter(async ({ adapter, isRecorded }) => {
    createdAt = hoursAgo(1.5);
    await expect(adapter.planEnvironment({ ...environment, appliedDatabaseWorkloads: [], attemptedSpecs: [database] }, [database]))
      .rejects.toThrow('Soldeck cannot prove that the change made it');
    expect(isRecorded()).toBe(false);
  }));
});
