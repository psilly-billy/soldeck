import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, vi } from 'vitest';
import { GcpOpenTofuStructuralAdapter } from '../apps/worker/src/opentofu-runner';
import { preserveDatabaseDiskGrowth } from '../apps/worker/src/opentofu-variables';
import { readDatabaseDiskSize } from '../apps/worker/src/opentofu-google-apis';
import { readArtifact, structuralPlanKey } from '../packages/gcp/src/structural-artifact-store';
import { InMemoryStructuralArtifactStore } from '../packages/gcp/src/fakes/structural-artifact-store';
import type { PlannedResource } from '../packages/core/src/managed-resources';

const database: Extract<PlannedResource, { resourceType: 'database' }> = {
  id: 'database',
  resourceType: 'database',
  spec: {
    name: 'db',
    postgresVersion: 'POSTGRES_16',
    tierPreset: 'micro',
    privateNetworking: true,
    boundWorkloads: [],
    storageGb: 10,
    diskAutoresizeLimitGb: 0,
  },
};

async function showDisks(cwd: string, changes?: Map<string, number>) {
  type Disk = { name: string; storage_gb: number };
  const vars = JSON.parse(await readFile(join(cwd, 'terraform.tfvars.json'), 'utf8')) as {
    databases: Record<string, Disk & { read_replicas: Disk[] }>;
  };
  const disks = Object.values(vars.databases).flatMap(db => [db, ...db.read_replicas]);
  return JSON.stringify({
    format_version: '1.2',
    planned_values: { root_module: { resources: disks.map(disk => ({
      address: disk.name, type: 'google_sql_database_instance', mode: 'managed',
      values: { name: disk.name, settings: [{ disk_size: changes?.get(disk.name) ?? disk.storage_gb }] },
    })) } },
    resource_changes: disks.map(disk => ({
      address: disk.name, type: 'google_sql_database_instance', mode: 'managed',
      change: { actions: [disk.name.endsWith('-new') ? 'create' : 'update'] },
    })),
  });
}

const service: Extract<PlannedResource, { resourceType: 'service' }> = {
  id: 'api',
  resourceType: 'service',
  spec: {
    name: 'api',
    port: 8080,
    cpuPreset: '1',
    memoryPreset: '512Mi',
    minInstances: 0,
    maxInstances: 3,
    ingress: 'private',
    computeDriver: 'cloud_run',
  },
};

test('planning floors disk size at live growth while preserving explicit increases and enforcing limits', () => {
  const live = new Map([['database', 20]]);
  expect(preserveDatabaseDiskGrowth([database], live)[0].spec).toMatchObject({ storageGb: 20 });
  expect(database.spec.storageGb).toBe(10);
  expect(preserveDatabaseDiskGrowth([{ ...database, spec: { ...database.spec, storageGb: 30 } }], live)[0].spec)
    .toMatchObject({ storageGb: 30 });
  expect(preserveDatabaseDiskGrowth([database], new Map())[0].spec).toMatchObject({ storageGb: 10 });
  // Exact boundary: limit equals live size is allowed.
  expect(preserveDatabaseDiskGrowth([{ ...database, spec: { ...database.spec, diskAutoresize: true, diskAutoresizeLimitGb: 20 } }], live)[0].spec)
    .toMatchObject({ storageGb: 20, diskAutoresizeLimitGb: 20 });
  // Limit below live auto-grown disk fails with current size context.
  expect(() => preserveDatabaseDiskGrowth([{ ...database, spec: { ...database.spec, diskAutoresizeLimitGb: 15 } }], live))
    .toThrow('current 20 GB');
  // Limit below explicitly requested increase fails with requested size context.
  expect(() => preserveDatabaseDiskGrowth([{ ...database, spec: { ...database.spec, storageGb: 40, diskAutoresize: true, diskAutoresizeLimitGb: 30 } }], live))
    .toThrow('requested 40 GB');
  // Disabled auto-resize normalizes stale limits to 0 without blocking on live growth.
  expect(preserveDatabaseDiskGrowth([{ ...database, spec: { ...database.spec, diskAutoresize: false, diskAutoresizeLimitGb: 15 } }], live)[0].spec)
    .toMatchObject({ storageGb: 20, diskAutoresize: false, diskAutoresizeLimitGb: 0 });
  // Mixed resources preserve non-databases and brand-new databases untouched.
  const brandNew: Extract<PlannedResource, { resourceType: 'database' }> = {
    id: 'new-db',
    resourceType: 'database',
    spec: { ...database.spec, name: 'new-db', storageGb: 15 },
  };
  const mixed = preserveDatabaseDiskGrowth([service, database, brandNew], live);
  expect(mixed[0]).toBe(service);
  expect(mixed[1].spec).toMatchObject({ storageGb: 20 });
  expect(mixed[2]).toBe(brandNew);
});

test('live disk read sends the given access token, accepts new instances and numeric sizes, and rejects invalid reads', async () => {
  const mock = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ settings: { dataDiskSizeGb: '40' } }))
    .mockResolvedValueOnce(Response.json({ settings: { dataDiskSizeGb: 64 } }))
    .mockResolvedValueOnce(Response.json({}, { status: 404 }))
    .mockResolvedValueOnce(Response.json({}, { status: 403 }))
    .mockResolvedValueOnce(Response.json({ settings: { dataDiskSizeGb: 'invalid' } }))
    .mockResolvedValueOnce(Response.json({ settings: { dataDiskSizeGb: '9' } }))
    .mockResolvedValueOnce(Response.json({ settings: { dataDiskSizeGb: '65537' } }));
  vi.stubGlobal('fetch', mock);
  try {
    expect(await readDatabaseDiskSize('test-project', 'db', 'access-token')).toBe(40);
    expect(mock.mock.calls[0][1]?.headers).toEqual({ Authorization: 'Bearer access-token' });
    expect(await readDatabaseDiskSize('test-project', 'db', 'access-token')).toBe(64);
    expect(await readDatabaseDiskSize('test-project', 'new', 'access-token')).toBeNull();
    await expect(readDatabaseDiskSize('test-project', 'db', 'access-token')).rejects.toThrow('HTTP 403');
    await expect(readDatabaseDiskSize('test-project', 'db', 'access-token')).rejects.toThrow('invalid disk size');
    await expect(readDatabaseDiskSize('test-project', 'db', 'access-token')).rejects.toThrow('invalid disk size');
    await expect(readDatabaseDiskSize('test-project', 'db', 'access-token')).rejects.toThrow('invalid disk size');
  } finally {
    vi.unstubAllGlobals();
  }
});

test('preserveDatabaseDiskGrowth preserves independent replica growth, enforces primary-size floor on replicas, and handles explicit increases and disabled autoresize', () => {
  const dbWithReplicas: Extract<PlannedResource, { resourceType: 'database' }> = {
    id: 'db-1',
    resourceType: 'database',
    spec: {
      name: 'orders-primary',
      postgresVersion: 'POSTGRES_16',
      tierPreset: 'small',
      privateNetworking: true,
      boundWorkloads: [],
      storageGb: 20,
      backupEnabled: true,
      pointInTimeRecovery: true,
      diskAutoresize: true,
      diskAutoresizeLimitGb: 0,
      readReplicas: [
        { name: 'orders-read-1', tierPreset: 'small', storageGb: 20, availabilityType: 'ZONAL' },
        { name: 'orders-read-2', region: 'us-west1', tierPreset: 'medium', storageGb: 30, availabilityType: 'REGIONAL' },
      ],
    },
  };

  // 1. Primary auto-grows to 35 GB while replicas stay unchanged at desired 20/30 -> both replicas rise to primary floor 35 GB.
  const primaryOnly = preserveDatabaseDiskGrowth([dbWithReplicas], new Map([['db-1', 35]]));
  expect(primaryOnly[0].spec).toMatchObject({
    storageGb: 35,
    readReplicas: [
      { name: 'orders-read-1', storageGb: 35 },
      { name: 'orders-read-2', storageGb: 35 },
    ],
  });
  // Input object is not mutated.
  expect(dbWithReplicas.spec.readReplicas?.[0].storageGb).toBe(20);

  // 2. Replica 1 independently auto-grows to 45 GB while primary stays 20 GB.
  const replicaOnly = preserveDatabaseDiskGrowth([dbWithReplicas], new Map([['db-1/orders-read-1', 45]]));
  expect(replicaOnly[0].spec).toMatchObject({
    storageGb: 20,
    readReplicas: [
      { name: 'orders-read-1', storageGb: 45 },
      { name: 'orders-read-2', storageGb: 30 },
    ],
  });

  // 3. Simultaneous primary + replica growth + explicit larger increase on replica 2.
  const bothGrown = preserveDatabaseDiskGrowth(
    [
      {
        ...dbWithReplicas,
        spec: {
          ...dbWithReplicas.spec,
          readReplicas: [
            { name: 'orders-read-1', tierPreset: 'small', storageGb: 20, availabilityType: 'ZONAL' },
            { name: 'orders-read-2', region: 'us-west1', tierPreset: 'medium', storageGb: 60, availabilityType: 'REGIONAL' },
          ],
        },
      },
    ],
    new Map([
      ['db-1', 28],
      ['db-1/orders-read-1', 42],
      ['db-1/orders-read-2', 35],
    ]),
  );
  expect(bothGrown[0].spec).toMatchObject({
    storageGb: 28,
    readReplicas: [
      { name: 'orders-read-1', storageGb: 42 },
      { name: 'orders-read-2', storageGb: 60 },
    ],
  });

  // 4. Disabled autoresize normalizes cap to 0 while still preserving live growth on primary and replicas.
  const disabledAutoresize = preserveDatabaseDiskGrowth(
    [{ ...dbWithReplicas, spec: { ...dbWithReplicas.spec, diskAutoresize: false, diskAutoresizeLimitGb: 15 } }],
    new Map([
      ['db-1', 25],
      ['db-1/orders-read-1', 40],
    ]),
  );
  expect(disabledAutoresize[0].spec).toMatchObject({
    storageGb: 25,
    diskAutoresize: false,
    diskAutoresizeLimitGb: 0,
    readReplicas: [
      { name: 'orders-read-1', storageGb: 40 },
      { name: 'orders-read-2', storageGb: 30 },
    ],
  });

  // 5. Finite cap below live primary growth still throws clearly.
  expect(() => preserveDatabaseDiskGrowth(
    [{ ...dbWithReplicas, spec: { ...dbWithReplicas.spec, diskAutoresize: true, diskAutoresizeLimitGb: 25 } }],
    new Map([['db-1', 30]]),
  )).toThrow('current 30 GB');

  // 6. Untouched database with replicas (no live sizes, autoresize enabled) returns original reference.
  const untouched = preserveDatabaseDiskGrowth([dbWithReplicas], new Map());
  expect(untouched[0]).toBe(dbWithReplicas);
});

test('GcpOpenTofuStructuralAdapter reads live primary and replica disk sizes, persists effective sizes in saved plan, and aborts on read errors', async () => {
  const root = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.db-disk-growth-'));
  try {
    const planStdout = [
      JSON.stringify({ type: 'planned_change', change: { action: 'update', resource: { resource_key: 'db-1', resource_type: 'google_sql_database_instance', resource_name: 'databases' } } }),
      JSON.stringify({ type: 'change_summary', changes: { add: 0, change: 1, remove: 0 } }),
    ].join('\n');

    const seenReads: string[] = [];
    const readDisk = vi.fn(async (_projectId: string, instanceName: string) => {
      seenReads.push(instanceName);
      if (instanceName === 'orders-primary') return 32;
      if (instanceName === 'orders-read-existing') return 50;
      if (instanceName === 'orders-read-new') return null; // 404 new replica not created yet
      return null;
    });

    const store = new InMemoryStructuralArtifactStore();
    const adapter = new GcpOpenTofuStructuralAdapter({
      artifactStore: store,
      stateBucket: 'soldeck-state',
      workDirectory: join(root, 'runs'),
      planDirectory: join(root, 'plans'),
      accessToken: async () => 'access-token',
      readDatabaseDiskSize: readDisk,
      execute: async (args, { cwd }) => {
        if (args[0] === 'init') {
          await writeFile(join(cwd, '.terraform.lock.hcl'), 'lock');
          return '';
        }
        if (args[0] === 'plan') {
          await writeFile(join(cwd, 'approved.tfplan'), 'plan-bytes');
          return planStdout;
        }
        return args[0] === 'show' ? await showDisks(cwd) : '';
      },
    });

    const plannedResources: PlannedResource[] = [
      {
        id: 'db-1',
        resourceType: 'database',
        spec: {
          name: 'orders-primary',
          postgresVersion: 'POSTGRES_16',
          tierPreset: 'small',
          privateNetworking: true,
          boundWorkloads: [],
          storageGb: 20,
          backupEnabled: true,
          pointInTimeRecovery: true,
          diskAutoresize: true,
          diskAutoresizeLimitGb: 0,
          readReplicas: [
            { name: 'orders-read-existing', tierPreset: 'small', storageGb: 20, availabilityType: 'ZONAL' },
            { name: 'orders-read-new', region: 'us-west1', tierPreset: 'medium', storageGb: 25, availabilityType: 'ZONAL' },
          ],
        },
      },
    ];

    const environment = {
      organizationId: 'org-1', environmentId: 'env-1', projectId: 'example-project',
      region: 'us-central1', changeId: 'chg-1', resourceId: 'db-1',
    };
    const plan = await adapter.planEnvironment(environment, plannedResources);

    expect(seenReads).toEqual(['orders-primary', 'orders-read-existing', 'orders-read-new']);
    const savedVars = JSON.parse(
      (await readArtifact(store, structuralPlanKey(environment, plan.planRef) + '/approved.tfvars.json'))!.bytes.toString(),
    ) as {
      databases: {
        'db-1': {
          storage_gb: number;
          read_replicas: Array<{ name: string; storage_gb: number }>;
        };
      };
    };
    expect(savedVars.databases['db-1'].storage_gb).toBe(32);
    expect(savedVars.databases['db-1'].read_replicas).toEqual([
      expect.objectContaining({ name: 'orders-read-existing', storage_gb: 50 }),
      expect.objectContaining({ name: 'orders-read-new', storage_gb: 32 }),
    ]);

    // Provider read failure on a replica aborts before invoking OpenTofu.
    const executeSpy = vi.fn();
    const failingAdapter = new GcpOpenTofuStructuralAdapter({
      artifactStore: store,
      stateBucket: 'soldeck-state',
      workDirectory: join(root, 'runs-fail'),
      planDirectory: join(root, 'plans-fail'),
      accessToken: async () => 'access-token',
      readDatabaseDiskSize: async (_projectId, instanceName) => {
        if (instanceName === 'orders-read-existing') {
          throw new Error('Could not read the current Cloud SQL disk size (HTTP 503).');
        }
        return 32;
      },
      execute: executeSpy,
    });

    await expect(
      failingAdapter.planEnvironment(
        {
          organizationId: 'org-1',
          environmentId: 'env-1',
          projectId: 'example-project',
          region: 'us-central1',
          changeId: 'chg-2',
          resourceId: 'db-1',
        },
        plannedResources,
      ),
    ).rejects.toThrow('HTTP 503');
    expect(executeSpy).not.toHaveBeenCalled();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each([
  { label: 'primary grew', primary: 31, replica: 40, error: /db.*31 GB.*30 GB.*Re-plan required/ },
  { label: 'replica grew', primary: 30, replica: 41, error: /read-existing.*41 GB.*40 GB.*Re-plan required/ },
  { label: 'sizes match', primary: 30, replica: 40 },
  { label: 'approved expansion', primary: 20, replica: 25 },
  { label: 'missing existing instance', primary: null, replica: 40, error: /Could not verify.*db.*Re-plan required/ },
  { label: 'replica read unavailable', primary: 30, replica: new Error('HTTP 503'), error: /HTTP 503/ },
])('apply-time disk validation uses the binary plan values when $label', async ({ primary, replica, error }) => {
  const root = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.db-disk-growth-'));
  const environment = {
    organizationId: 'org', environmentId: 'env', projectId: 'project',
    region: 'us-central1', resourceId: database.id, changeId: 'change',
  };
  const store = new InMemoryStructuralArtifactStore();
  let planning = true;
  const readDiskSize = vi.fn(async (_projectId: string, name: string) => {
    if (planning || name === 'read-new') return null;
    const size = name === 'db' ? primary : replica;
    if (size instanceof Error) throw size;
    return size;
  });
  const execute = vi.fn(async (args: readonly string[], { cwd }: { cwd: string }) => {
    if (args[0] === 'show') return showDisks(cwd, new Map([['db', 30], ['read-existing', 40]]));
    if (args[0] === 'plan') {
      await writeFile(join(cwd, 'approved.tfplan'), 'binary plan');
      return JSON.stringify({ type: 'change_summary', changes: { add: 1, change: 2, remove: 0 } });
    }
    return '';
  });
  const reconcileRuntimeIam = vi.fn(async (_target: unknown, _bindings: unknown, _revokeOnly: boolean) => {});
  const options = {
    stateBucket: 'state', artifactStore: store, workDirectory: root, execute, reconcileRuntimeIam,
    accessToken: async () => 'token', readDatabaseDiskSize: readDiskSize,
  };
  try {
    const { planRef } = await new GcpOpenTofuStructuralAdapter(options).planEnvironment(environment, [{
      ...database, spec: { ...database.spec, storageGb: 50, readReplicas: [
        { name: 'read-existing', tierPreset: 'small', storageGb: 50 },
        { name: 'read-new', tierPreset: 'small', storageGb: 50 },
      ] },
    }]);
    planning = false;
    readDiskSize.mockClear();
    const journalKey = structuralPlanKey(environment, planRef) + '/apply.json';
    reconcileRuntimeIam.mockImplementation(async (_target, _bindings, revokeOnly) => {
      if (revokeOnly) {
        const journal = await store.get(journalKey);
        expect(journal.kind === 'ok' && JSON.parse(journal.value.bytes.toString())).toMatchObject({
          phase: 'apply_started', executorStatus: 'running',
        });
      }
    });
    const application = new GcpOpenTofuStructuralAdapter(options).applyEnvironment(environment, planRef);
    if (error) {
      await expect(application).rejects.toThrow(error);
      expect(await store.get(journalKey)).toEqual({ kind: 'not_found' });
      expect(reconcileRuntimeIam).not.toHaveBeenCalled();
    } else {
      await expect(application).resolves.toEqual({ nativeName: 'db' });
      expect(readDiskSize.mock.calls.map(([, name]) => name)).toEqual(['db', 'read-existing', 'read-new']);
      expect(readDiskSize.mock.invocationCallOrder.at(-1)!).toBeLessThan(reconcileRuntimeIam.mock.invocationCallOrder[0]);
      expect(reconcileRuntimeIam.mock.calls.map(([, , revokeOnly]) => revokeOnly)).toEqual([false]);
    }
    expect(execute.mock.calls.filter(([args]) => args[0] === 'apply')).toHaveLength(error ? 0 : 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
