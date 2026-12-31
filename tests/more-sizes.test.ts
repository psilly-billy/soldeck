import { describe, expect, test } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  cpuMemoryProblem, cpuPresets, DATABASE_MACHINES, databaseTiers, DEFAULT_SCHEDULE_TIME_ZONE, estimateResourceCost,
  InvalidManagedResource, memoryPresets, memoryPresetsFor, parseDatabaseSpec, parseJobSpec, parseServiceSpec, replicaTiers,
  scheduleTimeZoneProblem, scheduleTimeZones, type CpuPreset, type MemoryPreset,
} from '../packages/core/src/index';
import {
  buildEnvironmentRecords, ENVIRONMENT_RECORDS_FORMAT_VERSION, parseEnvironmentRecords, type EnvironmentRecordsSource,
} from '../packages/core/src/project-records';
import { buildOpenTofuVariables } from '../apps/worker/src/opentofu-variables';
import { fakeSettingLines } from '../packages/core/src/fakes/plan-setting-lines';

/** The pairs Cloud Run accepts (docs.cloud.google.com/run/docs/configuring/services/cpu), as Soldeck offers them. */
const ALLOWED: Record<CpuPreset, readonly MemoryPreset[]> = {
  1: ['512Mi', '1Gi', '2Gi'],
  2: ['512Mi', '1Gi', '2Gi', '4Gi', '8Gi'],
  4: ['2Gi', '4Gi', '8Gi', '16Gi'],
  8: ['4Gi', '8Gi', '16Gi', '32Gi'],
};
const PAIRS = cpuPresets.flatMap(cpu => memoryPresets.map(memory => [cpu, memory] as const));

const service = { name: 'api', port: 8080, minInstances: 0, maxInstances: 2, ingress: 'private', computeDriver: 'cloud_run' } as const;
const job = { name: 'report', computeDriver: 'cloud_run', command: [], args: [] } as const;
const target = { organizationId: 'org', environmentId: 'env', projectId: 'project', region: 'europe-west1' };
const database = {
  name: 'main', postgresVersion: 'POSTGRES_16', storageGb: 20, privateNetworking: true, boundWorkloads: [],
} as const;

describe('CPU and memory', () => {
  test('the presets', () => {
    expect(cpuPresets).toEqual(['1', '2', '4', '8']);
    expect(memoryPresets).toEqual(['512Mi', '1Gi', '2Gi', '4Gi', '8Gi', '16Gi', '32Gi']);
    for (const cpu of cpuPresets) expect(memoryPresetsFor(cpu), cpu).toEqual(ALLOWED[cpu]);
  });

  test.each(PAIRS)('%s CPU with %s: the same answer for a service, a job and the rule', (cpu, memory) => {
    const allowed = ALLOWED[cpu].includes(memory);
    expect(cpuMemoryProblem(cpu, memory) === null).toBe(allowed);
    const parsedService = () => parseServiceSpec({ ...service, cpuPreset: cpu, memoryPreset: memory });
    const parsedJob = () => parseJobSpec({ ...job, cpuPreset: cpu, memoryPreset: memory });
    if (allowed) {
      expect(parsedService()).toMatchObject({ cpuPreset: cpu, memoryPreset: memory });
      expect(parsedJob()).toMatchObject({ cpuPreset: cpu, memoryPreset: memory });
    } else {
      const problem = cpuMemoryProblem(cpu, memory)!;
      expect(parsedService).toThrow(new InvalidManagedResource(problem));
      expect(parsedJob).toThrow(new InvalidManagedResource(problem));
    }
  });

  test('a refusal names what to choose instead, in plain words', () => {
    expect(cpuMemoryProblem('1', '4Gi')).toBe('4 GiB of memory needs at least 2 CPUs. Choose 2 CPUs or more, or less memory.');
    expect(cpuMemoryProblem('2', '16Gi')).toBe('16 GiB of memory needs at least 4 CPUs. Choose 4 CPUs or more, or less memory.');
    expect(cpuMemoryProblem('4', '32Gi')).toBe('32 GiB of memory needs at least 8 CPUs. Choose 8 CPUs or more, or less memory.');
    expect(cpuMemoryProblem('4', '1Gi')).toBe('4 CPUs need at least 2 GiB of memory. Choose 2 GiB or more, or fewer CPUs.');
    expect(cpuMemoryProblem('8', '2Gi')).toBe('8 CPUs need at least 4 GiB of memory. Choose 4 GiB or more, or fewer CPUs.');
    for (const [cpu, memory] of PAIRS) expect(cpuMemoryProblem(cpu, memory) ?? '').not.toMatch(/\u2014/);
  });

  test('an unknown CPU or memory value is refused for a service and a job', () => {
    for (const parse of [parseServiceSpec, parseJobSpec] as ((input: unknown) => unknown)[]) {
      const base = parse === parseServiceSpec ? service : job;
      expect(() => parse({ ...base, cpuPreset: '6', memoryPreset: '8Gi' })).toThrow('Choose 1, 2, 4 or 8 CPUs.');
      expect(() => parse({ ...base, cpuPreset: '2', memoryPreset: '3Gi' })).toThrow(/Choose a memory size of 512Mi, .* or 32Gi\./);
      expect(() => parse({ ...base, memoryPreset: '1Gi' })).toThrow(InvalidManagedResource);
    }
  });

  test('specs saved with the old sizes parse to exactly what was stored', () => {
    const oldService = { ...service, cpuPreset: '2', memoryPreset: '4Gi' };
    expect(parseServiceSpec(oldService)).toEqual(oldService);
    const oldJob = { name: 'report', computeDriver: 'cloud_run', command: ['node'], args: ['report.js'], cpuPreset: '1', memoryPreset: '2Gi', schedule: '0 2 * * *' };
    expect(parseJobSpec(oldJob)).toEqual(oldJob);
    expect(parseJobSpec({ ...job, cpuPreset: '1', memoryPreset: '512Mi' })).toEqual({ ...job, cpuPreset: '1', memoryPreset: '512Mi' });
  });

  test('the sizes reach OpenTofu as they are, and the cost estimate counts them', () => {
    const variables = buildOpenTofuVariables(target, [
      { id: 'big', resourceType: 'service', spec: parseServiceSpec({ ...service, cpuPreset: '4', memoryPreset: '16Gi', minInstances: 1 }) },
      { id: 'batch', resourceType: 'job', spec: parseJobSpec({ ...job, cpuPreset: '8', memoryPreset: '32Gi' }) },
    ]) as { services: Record<string, Record<string, unknown>>; jobs: Record<string, Record<string, unknown>> };
    expect(variables.services.big).toMatchObject({ cpu: '4', memory: '16Gi' });
    expect(variables.jobs.batch).toMatchObject({ cpu: '8', memory: '32Gi' });
    const small = estimateResourceCost({ resourceType: 'service', spec: { ...service, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 1 } }, 'europe-west1');
    const big = estimateResourceCost({ resourceType: 'service', spec: { ...service, cpuPreset: '4', memoryPreset: '16Gi', minInstances: 1 } }, 'europe-west1');
    expect('monthlyUsd' in big && 'monthlyUsd' in small && big.monthlyUsd > small.monthlyUsd * 4).toBe(true);
  });
});

describe('database sizes', () => {
  test('large and xlarge are custom machines with their CPUs and memory', () => {
    expect(databaseTiers).toEqual(['micro', 'small', 'medium', 'large', 'xlarge']);
    expect(replicaTiers).toEqual(['small', 'medium', 'large', 'xlarge']);
    expect(DATABASE_MACHINES.large).toEqual({ machineType: 'db-custom-4-15360', vcpu: 4, memoryGib: 15, label: '4 vCPU, 15 GB memory' });
    expect(DATABASE_MACHINES.xlarge).toEqual({ machineType: 'db-custom-8-30720', vcpu: 8, memoryGib: 30, label: '8 vCPU, 30 GB memory' });
  });

  test.each(['large', 'xlarge'] as const)('a %s database and replica are accepted, priced and sent to OpenTofu', tier => {
    for (const engine of [{ postgresVersion: 'POSTGRES_16' }, { mysqlVersion: 'MYSQL_8_4' }]) {
      const { postgresVersion: _, ...rest } = database;
      const spec = parseDatabaseSpec({ ...rest, ...engine, tierPreset: tier, readReplicas: [{ name: 'main-read', tierPreset: tier, storageGb: 20 }] });
      expect(spec).toMatchObject({ tierPreset: tier, readReplicas: [{ tierPreset: tier }] });
      const variables = buildOpenTofuVariables(target, [{ id: 'db', resourceType: 'database', spec }]) as
        { databases: Record<string, { tier: string; read_replicas: { tier: string }[] }> };
      expect(variables.databases.db.tier).toBe(tier);
      expect(variables.databases.db.read_replicas[0].tier).toBe(tier);
    }
    const medium = estimateResourceCost({ resourceType: 'database', spec: { ...database, tierPreset: 'medium' } }, 'europe-west1');
    const bigger = estimateResourceCost({ resourceType: 'database', spec: { ...database, tierPreset: tier } }, 'europe-west1');
    expect('lines' in bigger && bigger.lines[0].label).toBe(`Instance: ${tier} (${DATABASE_MACHINES[tier].label})`);
    expect('monthlyUsd' in bigger && 'monthlyUsd' in medium && bigger.monthlyUsd > medium.monthlyUsd).toBe(true);
  });

  test('a replica is never micro, and an unknown size is refused', () => {
    expect(() => parseDatabaseSpec({ ...database, tierPreset: 'small', readReplicas: [{ name: 'r', tierPreset: 'micro', storageGb: 20 }] }))
      .toThrow('Choose a supported read replica tier.');
    expect(() => parseDatabaseSpec({ ...database, tierPreset: 'huge' })).toThrow('Choose a supported Database tier.');
  });
});

describe('schedule time zones', () => {
  test('the list is sorted, has Etc/UTC, and every name in it passes the check', () => {
    const zones = scheduleTimeZones();
    expect(DEFAULT_SCHEDULE_TIME_ZONE).toBe('Etc/UTC');
    expect(zones).toContain('Etc/UTC');
    expect(zones).toContain('Europe/Berlin');
    expect([...zones].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))).toEqual(zones);
    expect(zones.filter(zone => scheduleTimeZoneProblem(zone) !== null)).toEqual([]);
  });

  // Names that differ between ICU versions (an alias, a renamed zone) must pass on Node 22 and 24 alike.
  test.each(['Europe/Berlin', 'America/New_York', 'America/Argentina/Buenos_Aires', 'America/Port-au-Prince', 'Etc/GMT+5',
    'Asia/Kolkata', 'Asia/Calcutta', 'US/Eastern', 'Europe/Kyiv', 'Europe/Kiev', 'UTC', 'Etc/UTC', 'EST5EDT'])('%s is accepted', zone => {
    expect(scheduleTimeZoneProblem(zone)).toBeNull();
  });

  test.each(['', ' ', 'europe/berlin', 'Europe/berlin', '+01:00', '-05:00', 'Mars/Olympus', 'Europe/Berlin/Mitte/Ost', 'Europe\\Berlin',
    'A'.repeat(70), 42, null, ['Europe/Berlin']])('%j is refused', zone => {
    expect(scheduleTimeZoneProblem(zone)).toMatch(/time zone name/);
  });

  test('a job stores a zone only when it is not Etc/UTC, and needs a schedule for it', () => {
    const scheduled = { ...job, cpuPreset: '1', memoryPreset: '512Mi', schedule: '0 2 * * *' };
    expect(parseJobSpec(scheduled)).not.toHaveProperty('timeZone');
    for (const zone of ['Etc/UTC', 'UTC', ' UTC ']) expect(parseJobSpec({ ...scheduled, timeZone: zone })).toEqual(parseJobSpec(scheduled));
    expect(parseJobSpec({ ...scheduled, timeZone: 'Europe/Berlin' })).toMatchObject({ timeZone: 'Europe/Berlin' });
    expect(parseJobSpec({ ...scheduled, timeZone: 'Europe/BERLIN' })).toMatchObject({ timeZone: 'Europe/Berlin' });
    expect(() => parseJobSpec({ ...scheduled, timeZone: 'Moon/Base' })).toThrow(InvalidManagedResource);
    const { schedule: _, ...unscheduled } = scheduled;
    expect(() => parseJobSpec({ ...unscheduled, timeZone: 'Europe/Berlin' }))
      .toThrow('A time zone needs a schedule. Add a schedule, or remove the time zone.');
  });

  test('OpenTofu gets the zone only when the job names one, so existing jobs plan no change', () => {
    const scheduled = { ...job, cpuPreset: '1', memoryPreset: '512Mi', schedule: '0 2 * * *' };
    const variables = buildOpenTofuVariables(target, [
      { id: 'utc', resourceType: 'job', spec: parseJobSpec(scheduled) },
      { id: 'berlin', resourceType: 'job', spec: parseJobSpec({ ...scheduled, name: 'berlin', timeZone: 'Europe/Berlin' }) },
    ]) as { jobs: Record<string, Record<string, unknown>> };
    expect(variables.jobs.utc).not.toHaveProperty('time_zone');
    expect(variables.jobs.berlin).toMatchObject({ schedule: '0 2 * * *', time_zone: 'Europe/Berlin' });
  });

  test('the fake preview names a time zone change, and nothing for a schedule added with its zone', () => {
    const scheduled = { ...job, cpuPreset: '1', memoryPreset: '512Mi', schedule: '0 2 * * *' };
    expect(fakeSettingLines('job', scheduled, { ...scheduled, timeZone: 'Europe/Berlin' })).toEqual(['  Time zone: Etc/UTC → Europe/Berlin']);
    const { schedule: _, ...unscheduled } = scheduled;
    expect(fakeSettingLines('job', unscheduled, { ...scheduled, timeZone: 'Europe/Berlin' }).join('\n')).not.toMatch(/Time zone/);
  });

  test('the module reads the zone from the job, with Etc/UTC when there is none', () => {
    const main = fs.readFileSync(path.join(__dirname, '../infra/opentofu/serverless-core/main.tf'), 'utf8');
    expect(main).toMatch(/time_zone\s*=\s*coalesce\(each\.value\.time_zone, "Etc\/UTC"\)/);
  });
});

describe('the records copy', () => {
  const ids = (n: number) => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
  const source = (jobSpec: object, databaseSpec: object): EnvironmentRecordsSource => ({
    installId: ids(1), instanceId: ids(2), schemaVersion: 60, writtenAt: '2026-12-01T10:00:00.000Z', organizationId: ids(3),
    application: { id: ids(4), name: 'Shop' },
    environment: { id: ids(5), name: 'prod', protectionTier: 'standard', reviewChanges: true, imageKeepCount: 5, imageKeepDays: 7, imageCleanupDryRun: false },
    cloudTarget: { id: ids(6), projectId: 'shop-prod-1', defaultRegion: 'europe-west1', stateBucket: 'shop-records', stateBucketSource: 'project' },
    resources: [
      { id: ids(7), resourceType: 'job', name: 'report', computeDriver: 'cloud_run', status: 'healthy', spec: jobSpec, appliedSpec: jobSpec, adoption: null, deploymentSource: null },
      { id: ids(8), resourceType: 'database', name: 'main', computeDriver: null, status: 'healthy', spec: databaseSpec, appliedSpec: null, adoption: null, deploymentSource: null },
    ],
  });
  const oldJob = { ...job, cpuPreset: '1', memoryPreset: '512Mi', schedule: '0 2 * * *' };

  test('a copy written before time zones (format 7) still reads, with its jobs in Etc/UTC', () => {
    const old = { ...buildEnvironmentRecords(source(oldJob, { ...database, tierPreset: 'medium' })), formatVersion: 7 };
    const read = parseEnvironmentRecords(JSON.stringify(old));
    expect(read.formatVersion).toBe(7);
    expect(read.resources.find(resource => resource.type === 'job')!.spec).toEqual(oldJob);
    expect(parseJobSpec(read.resources.find(resource => resource.type === 'job')!.spec)).toEqual(oldJob);
  });

  test('a new copy keeps the time zone and the bigger sizes, and is format 8 or later, which an older Soldeck refuses', () => {
    expect(ENVIRONMENT_RECORDS_FORMAT_VERSION).toBeGreaterThanOrEqual(8);
    const records = buildEnvironmentRecords(source({ ...oldJob, cpuPreset: '8', memoryPreset: '32Gi', timeZone: 'Europe/Berlin' }, { ...database, tierPreset: 'xlarge' }));
    const read = parseEnvironmentRecords(JSON.stringify(records));
    expect(read.resources.find(resource => resource.type === 'job')!.spec).toMatchObject({ timeZone: 'Europe/Berlin', cpuPreset: '8', memoryPreset: '32Gi' });
    expect(read.resources.find(resource => resource.type === 'database')!.spec).toMatchObject({ tierPreset: 'xlarge' });
    const newer = ENVIRONMENT_RECORDS_FORMAT_VERSION + 1;
    expect(() => parseEnvironmentRecords(JSON.stringify({ ...records, formatVersion: newer })))
      .toThrow(`records format ${newer}; this version reads up to ${ENVIRONMENT_RECORDS_FORMAT_VERSION}`);
  });
});
