import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { GCP_REGIONS } from '../apps/web/src/app/gcp-regions';
import { expandBlueprint, BLUEPRINT_CATALOG, blueprintCost } from '../packages/core/src/blueprints';
import {
  DATABASE_MACHINES, describePlanCosts, describeStorageGrowth, estimateCosts, estimateResourceCost, estimateScannedCost, describeCloneCost,
  aboutUsd, formatMonthly, formatWasMonthly, isUnpriced, memoryGib, type ResourceCost,
} from '../packages/core/src/cost-estimate';
import { costConfirmationWarning } from '../packages/core/src/cost-confirmation';
import { GCP_PRICES_AS_OF, PRICED_REGIONS, regionPrices } from '../packages/core/src/gcp-prices';
import { databaseTiers, parseDatabaseSpec } from '../packages/core/src/managed-extras';
import { cpuPresets, memoryPresets } from '../packages/core/src/managed-resources';
import { SERVICE_DOMAIN_SUPPORTED_REGIONS } from '../packages/core/src/service-domains';

const offeredRegions = GCP_REGIONS.flatMap(group => group.regions.map(region => region.id));

function priced(cost: ReturnType<typeof estimateResourceCost>): ResourceCost {
  if (isUnpriced(cost)) throw new Error(`no price for ${cost.unpricedRegion}`);
  return cost;
}

describe('bundled price table', () => {
  it('has a price for every region Soldeck offers, so a new region cannot ship without one', () => {
    for (const region of [...offeredRegions, ...SERVICE_DOMAIN_SUPPORTED_REGIONS]) {
      const prices = regionPrices(region);
      expect(prices, region).not.toBeNull();
      for (const [name, value] of Object.entries(prices!)) {
        expect(value, `${region} ${name}`).toBeGreaterThan(0);
      }
    }
  });

  // Cloud Run's pricing tiers as its locations page lists them (https://cloud.google.com/run/docs/locations).
  const CLOUD_RUN_TIER_1 = ['asia-east1', 'asia-northeast1', 'asia-northeast2', 'asia-south1', 'asia-southeast3', 'europe-north1',
    'europe-north2', 'europe-southwest1', 'europe-west1', 'europe-west4', 'europe-west8', 'europe-west9', 'me-west1',
    'northamerica-south1', 'us-central1', 'us-east1', 'us-east4', 'us-east5', 'us-south1', 'us-west1'];
  const CLOUD_RUN_TIER_2 = ['africa-south1', 'asia-east2', 'asia-northeast3', 'asia-southeast1', 'asia-southeast2', 'asia-south2',
    'australia-southeast1', 'australia-southeast2', 'europe-central2', 'europe-west10', 'europe-west12', 'europe-west2',
    'europe-west3', 'europe-west6', 'me-central1', 'me-central2', 'northamerica-northeast1', 'northamerica-northeast2',
    'southamerica-east1', 'southamerica-west1', 'us-west2', 'us-west3', 'us-west4'];

  it('charges each region the Cloud Run idle rate of the tier Google lists it under', () => {
    for (const region of PRICED_REGIONS) {
      const p = regionPrices(region)!;
      const tier = CLOUD_RUN_TIER_1.includes(region) ? 1 : CLOUD_RUN_TIER_2.includes(region) ? 2 : null;
      // Not on the locations page: the pricing page lists these two at Tier 1.
      const expected = tier ?? (['asia-southeast4', 'us-west8'].includes(region) ? 1 : null);
      expect(expected, `${region} has no known Cloud Run tier`).not.toBeNull();
      const rate = expected === 1 ? 0.0000025 : 0.0000035;
      expect([p.runIdleVcpuSecond, p.runIdleGibSecond], region).toEqual([rate, rate]);
      // Instance-based billing (CPU always allocated), from the same page, read 2026-12-18.
      expect([p.runInstanceVcpuSecond, p.runInstanceGibSecond], region).toEqual(expected === 1 ? [0.000018, 0.000002] : [0.0000216, 0.0000024]);
    }
  });

  it('has no row copied from another region: identical rows only where Google lists the same prices', () => {
    // Regions whose Cloud SQL and Cloud Run list prices are all equal on Google's pages (read 2026-12-10).
    // A row that equals another one outside these groups is a copy, as africa-south1 once was of us-central1.
    const listedTheSame = [
      ['asia-east1', 'europe-west1', 'us-central1', 'us-east1', 'us-east5', 'us-west1', 'us-west8'],
      ['asia-east2', 'southamerica-east1'],
      ['asia-northeast3', 'asia-southeast2', 'europe-west6'],
      ['asia-south1', 'europe-southwest1', 'us-south1'],
      ['asia-south2', 'europe-central2', 'europe-west12', 'europe-west2', 'europe-west3', 'us-west2', 'us-west3'],
      ['asia-southeast1', 'southamerica-west1'],
      ['asia-southeast3', 'asia-southeast4'],
      ['australia-southeast1', 'australia-southeast2'],
      ['europe-north1', 'europe-west4', 'me-west1'],
      ['europe-west8', 'europe-west9'],
      ['northamerica-northeast1', 'northamerica-northeast2'],
    ];
    const groups = new Map<string, string[]>();
    for (const region of PRICED_REGIONS) {
      const key = JSON.stringify(regionPrices(region));
      groups.set(key, [...groups.get(key) ?? [], region]);
    }
    const identical = [...groups.values()].filter(group => group.length > 1).map(group => [...group].sort());
    expect(identical.sort((a, b) => a[0]!.localeCompare(b[0]!))).toEqual(listedTheSame);
  });

  it('has every column in every priced region, each from its own listed price', () => {
    for (const region of PRICED_REGIONS) {
      const p = regionPrices(region)!;
      for (const [name, value] of Object.entries(p)) expect(value, `${region} ${name}`).toBeGreaterThan(0);
      // Regional HA is listed at twice the zonal price, for every machine and the disk.
      for (const [zonal, ha] of [['sqlMicro', 'sqlMicroHa'], ['sqlSmall', 'sqlSmallHa'], ['sqlVcpu', 'sqlVcpuHa'],
        ['sqlMemoryGib', 'sqlMemoryGibHa'], ['sqlPlusVcpu', 'sqlPlusVcpuHa'], ['sqlPlusMemoryGib', 'sqlPlusMemoryGibHa'],
        ['sqlSsdGib', 'sqlSsdGibHa']] as const) {
        expect(p[ha] / p[zonal], `${region} ${ha}`).toBeGreaterThan(1.9);
        expect(p[ha] / p[zonal], `${region} ${ha}`).toBeLessThan(2.1);
      }
      // Enterprise Plus costs more than Enterprise, and db-g1-small more than db-f1-micro: own columns, not copies.
      expect(p.sqlPlusVcpu, region).toBeGreaterThan(p.sqlVcpu);
      expect(p.sqlPlusMemoryGib, region).toBeGreaterThan(p.sqlMemoryGib);
      expect(p.sqlSmall, region).toBeGreaterThan(p.sqlMicro);
    }
    // Spot checks against Google's page for us-central1 (monthly, 730 hours).
    expect(regionPrices('us-central1')).toMatchObject({
      sqlSmall: 25.55, sqlSmallHa: 51.1, sqlPlusVcpu: 39.201, sqlPlusVcpuHa: 78.402, sqlPlusMemoryGib: 6.643, sqlPlusMemoryGibHa: 13.286,
    });
  });

  it('the cost scan prices every machine type it knows in every priced region, and nothing else', () => {
    const scan = (tier: string, region: string, availabilityType = 'ZONAL') =>
      estimateScannedCost({ resourceType: 'database', region, metadata: { tier, availabilityType, diskSizeGb: '10' } });
    for (const region of PRICED_REGIONS) {
      const p = regionPrices(region)!;
      for (const [tier, zonal, ha] of [
        ['db-f1-micro', p.sqlMicro, p.sqlMicroHa],
        ['db-g1-small', p.sqlSmall, p.sqlSmallHa],
        ['db-custom-2-7680', 2 * p.sqlVcpu + 7.5 * p.sqlMemoryGib, 2 * p.sqlVcpuHa + 7.5 * p.sqlMemoryGibHa],
        ['db-n1-standard-1', p.sqlVcpu + 3.75 * p.sqlMemoryGib, p.sqlVcpuHa + 3.75 * p.sqlMemoryGibHa],
        ['db-n1-highmem-2', 2 * p.sqlVcpu + 13 * p.sqlMemoryGib, 2 * p.sqlVcpuHa + 13 * p.sqlMemoryGibHa],
        ['db-perf-optimized-N-4', 4 * p.sqlPlusVcpu + 32 * p.sqlPlusMemoryGib, 4 * p.sqlPlusVcpuHa + 32 * p.sqlPlusMemoryGibHa],
      ] as const) {
        expect(scan(tier, region).monthlyUsd, `${tier} in ${region}`).toBeCloseTo(zonal + 10 * p.sqlSsdGib, 1);
        expect(scan(tier, region, 'REGIONAL').monthlyUsd, `${tier} HA in ${region}`).toBeCloseTo(ha + 10 * p.sqlSsdGibHa, 1);
      }
    }
    // A machine type or a region without a list price gets no amount, and says why: never another one's price.
    expect(scan('db-c4a-highmem-4', 'us-central1')).toEqual({
      unpricedReason: 'No amount: Soldeck has no list price for the Cloud SQL machine type db-c4a-highmem-4.',
    });
    expect(scan('db-f1-micro', 'mars-north1')).toEqual({ unpricedReason: 'No amount: Soldeck has no list prices for mars-north1.' });
    expect(estimateScannedCost({ resourceType: 'service', region: 'mars-north1', metadata: { minInstances: 1 } }))
      .toEqual({ unpricedReason: 'No amount: Soldeck has no list prices for mars-north1.' });
    // A multi-region bucket is charged by use anyway: no amount and nothing to explain.
    expect(estimateScannedCost({ resourceType: 'bucket', region: 'us', metadata: {} })).toEqual({});
  });

  it('names what a clone costs: the source machine, availability and disk, and the disk at its limit', () => {
    const p = regionPrices('europe-west1')!;
    const source = { resourceType: 'database' as const, region: 'europe-west1',
      metadata: { tier: 'db-custom-2-7680', availabilityType: 'REGIONAL', diskSizeGb: '50' } };
    const now = 2 * p.sqlVcpuHa + 7.5 * p.sqlMemoryGibHa + 50 * p.sqlSsdGibHa;
    const line = describeCloneCost(source, 100);
    expect(line).toContain(`Approximate cost of the clone: about $${Math.round(now)} a month (db-custom-2-7680, Regional HA, 50 GB disk), like the source.`);
    expect(line).toContain(`With its disk grown to the limit: about $${Math.round(now + 50 * p.sqlSsdGibHa)} a month.`);
    expect(line).toContain('for europe-west1');
    expect(describeCloneCost(source, 0)).toContain('Its disk can grow with no limit.');
    expect(describeCloneCost({ ...source, metadata: { tier: 'db-c4a-highmem-4' } }, undefined))
      .toBe('Approximate cost of the clone: No amount: Soldeck has no list price for the Cloud SQL machine type db-c4a-highmem-4. It is charged like the source database.');
  });

  it('leaves backups out of the amount and gives their price per GB: they are charged by the GB they store', () => {
    const spec = { name: 'orders', tierPreset: 'micro', storageGb: 100 };
    const one = priced(estimateResourceCost({ resourceType: 'database', spec: { ...spec, backupRetentionCount: 1 } }, 'us-central1'));
    const many = priced(estimateResourceCost({ resourceType: 'database', spec: { ...spec, backupRetentionCount: 30 } }, 'us-central1'));
    expect(many.monthlyUsd).toBe(one.monthlyUsd);
    expect(many.byUse).toContain('Backups (about $0.08 per GB they store a month; after the first, each stores only what changed)');
  });

  it('prices every database size, and each size is the machine the OpenTofu module creates', () => {
    const module = readFileSync(new URL('../infra/opentofu/serverless-core/main.tf', import.meta.url), 'utf8');
    const tiers = /tiers = \{([^}]*)\}/.exec(module)![1];
    const moduleTiers = Object.fromEntries([...tiers.matchAll(/(\w+)\s*=\s*"([^"]+)"/g)].map(match => [match[1], match[2]]));
    expect(Object.keys(moduleTiers).sort()).toEqual([...databaseTiers].sort());
    for (const tier of databaseTiers) {
      const machine = DATABASE_MACHINES[tier];
      expect(machine.machineType).toBe(moduleTiers[tier]);
      const custom = /^db-custom-(\d+)-(\d+)$/.exec(machine.machineType);
      if (custom) expect(machine).toMatchObject({ vcpu: Number(custom[1]), memoryGib: Number(custom[2]) / 1024 });
      for (const region of PRICED_REGIONS) {
        const cost = priced(estimateResourceCost({ resourceType: 'database', spec: { name: 'db', tierPreset: tier, storageGb: 10 } }, region));
        expect(cost.monthlyUsd, `${tier} in ${region}`).toBeGreaterThan(0);
      }
    }
  });

  it('understands every CPU and memory size a service can have', () => {
    for (const memory of memoryPresets) expect(memoryGib(memory), memory).toBeGreaterThan(0);
    for (const cpu of cpuPresets) expect(Number(cpu), cpu).toBeGreaterThan(0);
  });

  it('is dated', () => {
    expect(GCP_PRICES_AS_OF).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe('approximate monthly cost', () => {
  it('prices a database from its machine, disk, availability and read replicas', () => {
    // europe-west1 list prices: db-f1-micro 7.665, SSD 0.17 per GB (HA 0.34), vCPU 30.149 (HA 60.298), memory 5.11 per GB (HA 10.22).
    const micro = priced(estimateResourceCost({ resourceType: 'database', spec: parseDatabaseSpec({
      name: 'orders', postgresVersion: 'POSTGRES_16', tierPreset: 'micro', storageGb: 10,
    }) }, 'europe-west1'));
    expect(micro.monthlyUsd).toBeCloseTo(7.665 + 1.7, 2);
    expect(formatMonthly(micro.monthlyUsd)).toBe('about $9 a month');

    const regional = priced(estimateResourceCost({ resourceType: 'database', spec: parseDatabaseSpec({
      name: 'orders', postgresVersion: 'POSTGRES_16', tierPreset: 'small', storageGb: 20, availabilityType: 'REGIONAL',
      backupEnabled: true, pointInTimeRecovery: true,
      readReplicas: [{ name: 'orders-read', tierPreset: 'medium', storageGb: 20 }],
    }) }, 'europe-west1'));
    const primary = 60.298 + 3.75 * 10.22 + 20 * 0.34;
    const replica = 2 * 30.149 + 7.5 * 5.11 + 20 * 0.17;
    expect(regional.monthlyUsd).toBeCloseTo(primary + replica, 1);
    expect(regional.lines.map(line => line.label)).toEqual([
      'Instance: small (1 vCPU, 3.75 GB memory), Regional HA',
      'Storage: 20 GB SSD (Regional HA)',
      'Read replica orders-read: medium (2 vCPU, 7.5 GB memory), 20 GB SSD',
    ]);
  });

  it('gives the storage ceiling of a growth limit, and says when there is none', () => {
    const limited = priced(estimateResourceCost({ resourceType: 'database', spec: {
      name: 'db', tierPreset: 'micro', storageGb: 10, diskAutoresize: true, diskAutoresizeLimitGb: 100,
    } }, 'us-central1'));
    expect(limited.storageGrowth).toEqual({ limitGb: 100, maxStorageMonthlyUsd: 17 });
    expect(describeStorageGrowth(limited)).toBe('Storage increases on its own up to 100 GB: at that size the disks cost about $17 a month.');

    const unlimited = priced(estimateResourceCost({ resourceType: 'database', spec: {
      name: 'db', tierPreset: 'micro', storageGb: 10, diskAutoresize: true, diskAutoresizeLimitGb: 0,
    } }, 'us-central1'));
    expect(unlimited.storageGrowth).toEqual({ limitGb: null, maxStorageMonthlyUsd: null });
    // A database stored before the limit existed has no field at all: no limit.
    const old = priced(estimateResourceCost({ resourceType: 'database', spec: { name: 'db', tierPreset: 'micro', storageGb: 10 } }, 'us-central1'));
    expect(old.storageGrowth?.limitGb).toBeNull();
    const fixed = priced(estimateResourceCost({ resourceType: 'database', spec: {
      name: 'db', tierPreset: 'micro', storageGb: 10, diskAutoresize: false,
    } }, 'us-central1'));
    expect(fixed.storageGrowth).toBeUndefined();
  });

  it('charges minimum instances at the idle rate and says the rest is charged by use', () => {
    const zero = priced(estimateResourceCost({ resourceType: 'service', spec: { name: 'web', minInstances: 0, cpuPreset: '1', memoryPreset: '512Mi' } }, 'us-central1'));
    expect(zero).toMatchObject({ monthlyUsd: 0, lines: [] });
    expect(formatMonthly(zero.monthlyUsd)).toBe('charged by use');
    // us-central1 idle minimum instance: $0.0000025 per vCPU-second and per GiB-second, 730 hours a month.
    const warm = priced(estimateResourceCost({ resourceType: 'service', spec: { name: 'web', minInstances: 2, cpuPreset: '1', memoryPreset: '512Mi' } }, 'us-central1'));
    expect(warm.monthlyUsd).toBeCloseTo(2 * (0.0000025 + 0.5 * 0.0000025) * 730 * 3600, 2);
    expect(warm.lines[0].label).toBe('2 minimum instances kept warm (1 vCPU, 512Mi), while idle');
  });

  it('says "charged by use" for buckets and unscheduled jobs, and prices schedules and stored secrets', () => {
    expect(priced(estimateResourceCost({ resourceType: 'bucket', spec: { name: 'media' } }, 'us-central1')).monthlyUsd).toBe(0);
    expect(priced(estimateResourceCost({ resourceType: 'job', spec: { name: 'etl' } }, 'us-central1')).monthlyUsd).toBe(0);
    expect(priced(estimateResourceCost({ resourceType: 'job', spec: { name: 'etl', schedule: '0 * * * *' } }, 'us-central1')).monthlyUsd).toBe(0.1);
    expect(priced(estimateResourceCost({ resourceType: 'secret', spec: { name: 'key', hasValue: false } }, 'us-central1')).monthlyUsd).toBe(0);
    expect(priced(estimateResourceCost({ resourceType: 'secret', spec: { name: 'key', hasValue: true } }, 'us-central1')).monthlyUsd).toBe(0.06);
  });

  it('does not invent a price for a region it has none for', () => {
    const estimate = estimateCosts([
      { resourceType: 'database', spec: { name: 'db', tierPreset: 'micro', storageGb: 10 } },
      { resourceType: 'database', spec: { name: 'far', tierPreset: 'small', storageGb: 10, readReplicas: [{ name: 'r', tierPreset: 'small', storageGb: 10, region: 'mars-north1' }] } },
    ], 'us-central1');
    expect(estimate.incomplete).toBe(true);
    expect(estimate.resources[1]).toEqual({ resourceType: 'database', name: 'far', unpricedRegion: 'mars-north1' });
    expect(estimate.totalMonthlyUsd).toBeCloseTo(7.665 + 1.7, 2);
  });

  it('adds up what each Blueprint creates', () => {
    for (const blueprint of BLUEPRINT_CATALOG) {
      const resources = expandBlueprint(blueprint.id, { stackPrefix: 'demo' }, '00000000-0000-4000-8000-000000000001');
      const cost = blueprintCost(resources, 'us-central1');
      expect(cost.incomplete).toBe(false);
      const hasDatabase = resources.some(resource => resource.resourceType === 'database');
      if (hasDatabase) expect(cost.totalMonthlyUsd, blueprint.id).toBeGreaterThan(9);
      else expect(cost.totalMonthlyUsd, blueprint.id).toBeLessThan(1);
      expect(blueprint.costEstimate.notes).not.toMatch(/incurs charges/);
    }
    // n8n keeps 1 instance running by default (CPU always allocated: ~$58 at the instance-based rate, plus the
    // database); "Stop when idle" drops it to 0.
    const n8nRunning = blueprintCost(expandBlueprint('n8n-automation', { stackPrefix: 'demo' }, '00000000-0000-4000-8000-000000000001'), 'us-central1');
    const n8nIdle = blueprintCost(expandBlueprint('n8n-automation', { stackPrefix: 'demo', keepRunning: false }, '00000000-0000-4000-8000-000000000001'), 'us-central1');
    expect(n8nRunning.totalMonthlyUsd).toBeCloseTo(n8nIdle.totalMonthlyUsd + 57.82, 2);
    const n8nServiceRunning = priced(n8nRunning.resources.find(item => item.resourceType === 'service')!);
    const n8nServiceIdle = priced(n8nIdle.resources.find(item => item.resourceType === 'service')!);
    expect(n8nServiceRunning.lines).toEqual([{ label: '1 instance kept running (1 vCPU, 2Gi), CPU always allocated', monthlyUsd: 57.82 }]);
    expect(n8nServiceRunning.byUse).not.toContain('cost more than shown');
    expect(n8nServiceRunning.byUse).not.toContain('stops an instance within about 15 minutes');
    expect(n8nServiceIdle.monthlyUsd).toBe(0);
    expect(n8nServiceIdle.byUse).toContain('stops an instance within about 15 minutes');
  });
});

describe('cost lines of a change preview', () => {
  const db = (spec: Record<string, unknown>) => ({ id: 'db-1', resourceType: 'database' as const, spec: { name: 'orders', tierPreset: 'micro', storageGb: 10, ...spec } });
  const web = (minInstances: number) => ({ id: 'svc-1', resourceType: 'service' as const, spec: { name: 'web', minInstances, cpuPreset: '1', memoryPreset: '512Mi' } });

  it('names a new database with its cost and storage ceiling, and the total', () => {
    const lines = describePlanCosts([], [db({ diskAutoresize: true, diskAutoresizeLimitGb: 100 })], 'us-central1');
    expect(lines[0]).toBe('Approximate monthly cost:');
    expect(lines[1]).toBe('  Database orders (new): about $9 a month. Storage increases on its own up to 100 GB: at that size the disks cost about $17 a month.');
    expect(lines[2]).toBe('  Fixed charges of all resources in this environment: about $9 a month, was none.');
    expect(lines[3]).toContain('in US dollars');
    expect(lines[3]).toContain('https://cloud.google.com/products/calculator');
  });

  it('shows before and after when a change raises a fixed charge', () => {
    const lines = describePlanCosts([db({ diskAutoresizeLimitGb: 100 }), web(0)],
      [db({ diskAutoresizeLimitGb: 100, tierPreset: 'small' }), web(1)], 'us-central1');
    expect(lines).toContain('  Database orders: about $51 a month, was about $9 a month. Storage increases on its own up to 100 GB: at that size the disks cost about $17 a month.');
    expect(lines).toContain('  Service web: about $10 a month, up from no fixed charge.');
    expect(lines.find(line => line.includes('Fixed charges'))).toBe('  Fixed charges of all resources in this environment: about $61 a month, was about $9 a month.');
  });

  it('says every time that an existing database keeps growing without a limit', () => {
    const lines = describePlanCosts([db({}), web(0)], [db({}), web(0)], 'us-central1');
    expect(lines).toContain('  Database orders: storage increases on its own with no limit, as before. Set a storage growth limit in its settings to cap it.');
  });

  it('names what a removal saves, and is empty when nothing has a fixed charge', () => {
    expect(describePlanCosts([db({ diskAutoresizeLimitGb: 100 })], [], 'us-central1')).toContain('  Database orders (removed): its fixed charge of about $9 a month ends.');
    // Nothing new and nothing with a fixed charge changed: no cost section.
    expect(describePlanCosts([web(0)], [web(0)], 'us-central1')).toEqual([]);
  });

  it('names a new resource with no fixed charge as charged by use, so a new minimum-0 service has a cost section', () => {
    const lines = describePlanCosts([], [web(0), { id: 'b', resourceType: 'bucket', spec: { name: 'media' } }], 'us-central1');
    expect(lines[0]).toBe('Approximate monthly cost:');
    expect(lines).toContain('  Service web (new): no fixed charge. Requests, and CPU and memory while instances handle them, are charged by use. It scales to zero when idle.');
    expect(lines).toContain('  Bucket media (new): no fixed charge. Stored data, operations and network traffic are charged by use.');
    expect(lines).toContain('  Fixed charges of all resources in this environment: none.');
  });
});

describe('cost phrases read correctly for every amount', () => {
  it('puts "about" only before a rounded figure, in the "is" and the "was" form', () => {
    expect(aboutUsd(0)).toBe('$0');
    expect(aboutUsd(0.06)).toBe('less than $1');
    expect(aboutUsd(9.2)).toBe('about $9');
    expect(formatMonthly(0)).toBe('charged by use');
    expect(formatMonthly(0.1)).toBe('less than $1 a month');
    expect(formatMonthly(1240.4)).toBe('about $1,240 a month');
    expect(formatWasMonthly(0)).toBe('up from no fixed charge');
    expect(formatWasMonthly(0.1)).toBe('was less than $1 a month');
    expect(formatWasMonthly(9)).toBe('was about $9 a month');
  });

  it('a schedule added to a job is "less than $1 a month, up from no fixed charge"', () => {
    const job = (schedule?: string) => ({ id: 'j', resourceType: 'job' as const, spec: { name: 'etl', ...(schedule ? { schedule } : {}) } });
    const secret = (hasValue: boolean) => ({ id: 's', resourceType: 'secret' as const, spec: { name: 'key', hasValue } });
    const lines = describePlanCosts([job(), secret(true)], [job('0 * * * *')], 'us-central1');
    expect(lines).toContain('  Job etl: less than $1 a month, up from no fixed charge.');
    expect(lines).toContain('  Secret key (removed): its fixed charge of less than $1 a month ends.');
    expect(lines).toContain('  Fixed charges of all resources in this environment: less than $1 a month.');
    const raised = costConfirmationWarning([{ before: job(), after: job('0 * * * *') }], 'us-central1', 0);
    expect(raised?.message).toContain('This change adds less than $1 a month in fixed charges: the job etl: less than $1 a month, up from no fixed charge.');
    for (const text of [...lines, raised?.message ?? '']) {
      expect(text).not.toMatch(/about less than|was charged by use|a month less/);
    }
  });
});
