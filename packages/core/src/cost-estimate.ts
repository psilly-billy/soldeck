/**
 * Approximate monthly cost of what Soldeck creates, from the bundled price table (gcp-prices.ts).
 * Only fixed charges get a number: a Cloud SQL instance and its disk, Cloud Run minimum instances
 * kept warm (or kept running, with CPU always allocated), a Cloud Scheduler job, a stored secret version, the load balancer
 * of domains and the private DNS zone of calls to Internal services. Everything else is "charged by use".
 * It is an estimate for deciding, not a bill: see docs/adr/0011.
 */
import {
  GCP_PRICES_AS_OF, GLOBAL_PRICES, HOURS_PER_MONTH, POINT_IN_TIME_RECOVERY_COST, regionPrices, type RegionPrices,
} from './gcp-prices';
import type { databaseTiers } from './managed-extras';
import { PRIVATE_DNS_ZONE_MONTHLY_USD, serviceCallsArePrivate } from './private-service-calls';
import { ALERT_COST_NOTE } from './alerts';
import { firewallPolicyRuleCount, serviceFirewall } from './service-firewall';
import { serviceCdn } from './service-cdn';

export { GCP_PRICES_AS_OF, POINT_IN_TIME_RECOVERY_COST } from './gcp-prices';

export const PRICING_CALCULATOR_URL = 'https://cloud.google.com/products/calculator';

/** What every estimate leaves out, in one sentence. */
export const COST_ESTIMATE_EXCLUDES =
  'Not included: requests, network traffic, backups and storage as they are used, taxes, free allowances and discounts.';

/**
 * The machine behind each database size. The same machine types as the OpenTofu module
 * (`local.tiers` in infra/opentofu/serverless-core/main.tf); a test keeps the two equal.
 */
export const DATABASE_MACHINES = {
  micro: { machineType: 'db-f1-micro', label: 'shared vCPU, 0.6 GB memory' },
  small: { machineType: 'db-custom-1-3840', vcpu: 1, memoryGib: 3.75, label: '1 vCPU, 3.75 GB memory' },
  medium: { machineType: 'db-custom-2-7680', vcpu: 2, memoryGib: 7.5, label: '2 vCPU, 7.5 GB memory' },
  large: { machineType: 'db-custom-4-15360', vcpu: 4, memoryGib: 15, label: '4 vCPU, 15 GB memory' },
  xlarge: { machineType: 'db-custom-8-30720', vcpu: 8, memoryGib: 30, label: '8 vCPU, 30 GB memory' },
} as const satisfies Record<typeof databaseTiers[number], { machineType: string; label: string; vcpu?: number; memoryGib?: number }>;

export type CostedResourceType = 'service' | 'job' | 'database' | 'secret' | 'bucket' | 'topic' | 'alert';

export interface CostLine {
  label: string;
  monthlyUsd: number;
  /**
   * A charge several resources share (the environment's load balancer, its private DNS zone for
   * run.app). `estimateCosts` and `describePlanCosts` count it on the first resource that has it and
   * leave it out of the others.
   */
  shared?: 'load_balancer' | 'private_dns_zone';
}

export interface ResourceCost {
  resourceType: CostedResourceType;
  name: string;
  /** The fixed charges, about, in US dollars a month. 0: charged only by use. */
  monthlyUsd: number;
  lines: CostLine[];
  /** What is charged by use, on top of (or instead of) the fixed charges. */
  byUse: string;
  /**
   * A database whose storage increases on its own: how far, and what its disks then cost a month.
   * `limitGb` null: no limit.
   */
  storageGrowth?: { limitGb: number | null; maxStorageMonthlyUsd: number | null };
}

/** A resource Soldeck has no price for: its region (or a read replica's) is not in the table. */
export interface UnpricedResource {
  resourceType: CostedResourceType;
  name: string;
  unpricedRegion: string;
}

export interface CostEstimate {
  region: string;
  pricesAsOf: string;
  resources: (ResourceCost | UnpricedResource)[];
  /** Sum of the fixed charges of the priced resources. */
  totalMonthlyUsd: number;
  /** True when at least one resource could not be priced: the total leaves it out. */
  incomplete: boolean;
}

export interface CostedResource {
  resourceType: CostedResourceType;
  spec: unknown;
}

const SECONDS_PER_MONTH = HOURS_PER_MONTH * 3600;

function record(spec: unknown): Record<string, unknown> {
  return spec && typeof spec === 'object' && !Array.isArray(spec) ? spec as Record<string, unknown> : {};
}

function wholeNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

/** `512Mi` → 0.5, `2Gi` → 2 (GiB). */
export function memoryGib(preset: unknown): number {
  const match = typeof preset === 'string' ? /^(\d+(?:\.\d+)?)(Mi|Gi)$/.exec(preset) : null;
  if (!match) return 0.5;
  return match[2] === 'Gi' ? Number(match[1]) : Number(match[1]) / 1024;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** One Cloud SQL instance's machine, a month. */
function instanceMonthly(prices: RegionPrices, tier: unknown, regional: boolean): { label: string; monthlyUsd: number } {
  const size = typeof tier === 'string' && Object.prototype.hasOwnProperty.call(DATABASE_MACHINES, tier)
    ? tier as keyof typeof DATABASE_MACHINES : 'micro';
  const machine: { label: string; vcpu?: number; memoryGib?: number } = DATABASE_MACHINES[size];
  const monthlyUsd = machine.vcpu !== undefined && machine.memoryGib !== undefined
    ? machine.vcpu * (regional ? prices.sqlVcpuHa : prices.sqlVcpu) + machine.memoryGib * (regional ? prices.sqlMemoryGibHa : prices.sqlMemoryGib)
    : regional ? prices.sqlMicroHa : prices.sqlMicro;
  return { label: `${size} (${machine.label})${regional ? ', Regional HA' : ''}`, monthlyUsd };
}

function storageRate(prices: RegionPrices, regional: boolean) {
  return regional ? prices.sqlSsdGibHa : prices.sqlSsdGib;
}

/**
 * A database's storage growth limit in GB: null when its storage grows with no limit, undefined
 * when it does not grow on its own. Read from the spec alone, so it is known without a price.
 */
export function databaseStorageGrowthLimit(spec: unknown): number | null | undefined {
  return storageGrowthLimit(record(spec));
}

function storageGrowthLimit(spec: Record<string, unknown>): number | null | undefined {
  if (spec.diskAutoresize === false) return undefined;
  const limit = wholeNumber(spec.diskAutoresizeLimitGb, 0);
  return limit === 0 ? null : limit;
}

function estimateDatabase(spec: Record<string, unknown>, region: string): ResourceCost | UnpricedResource {
  const name = String(spec.name ?? '');
  const prices = regionPrices(region);
  if (!prices) return { resourceType: 'database', name, unpricedRegion: region };
  const regional = spec.availabilityType === 'REGIONAL';
  const storageGb = wholeNumber(spec.storageGb, 10);
  const instance = instanceMonthly(prices, spec.tierPreset, regional);
  const lines: CostLine[] = [
    { label: `Instance: ${instance.label}`, monthlyUsd: instance.monthlyUsd },
    { label: `Storage: ${storageGb} GB SSD${regional ? ' (Regional HA)' : ''}`, monthlyUsd: storageGb * storageRate(prices, regional) },
  ];
  const limit = storageGrowthLimit(spec);
  let maxStorage = limit === undefined || limit === null ? null : limit * storageRate(prices, regional);
  const replicas = Array.isArray(spec.readReplicas) ? spec.readReplicas.map(record) : [];
  for (const replica of replicas) {
    const replicaRegion = typeof replica.region === 'string' && replica.region ? replica.region : region;
    const replicaPrices = regionPrices(replicaRegion);
    if (!replicaPrices) return { resourceType: 'database', name, unpricedRegion: replicaRegion };
    const replicaRegional = replica.availabilityType === 'REGIONAL';
    const replicaStorage = wholeNumber(replica.storageGb, storageGb);
    const machine = instanceMonthly(replicaPrices, replica.tierPreset, replicaRegional);
    lines.push({
      label: `Read replica ${String(replica.name ?? '')}${replicaRegion === region ? '' : ` in ${replicaRegion}`}: ${machine.label}, ${replicaStorage} GB SSD`,
      monthlyUsd: machine.monthlyUsd + replicaStorage * storageRate(replicaPrices, replicaRegional),
    });
    // A replica grows with its primary, up to the same limit (or its own size when that is larger).
    if (maxStorage !== null && limit) maxStorage += Math.max(limit, replicaStorage) * storageRate(replicaPrices, replicaRegional);
  }
  const monthlyUsd = lines.reduce((sum, line) => sum + line.monthlyUsd, 0);
  return {
    resourceType: 'database', name, monthlyUsd: round2(monthlyUsd),
    lines: lines.map(line => ({ ...line, monthlyUsd: round2(line.monthlyUsd) })),
    // Cloud SQL charges backups by the GB they store, and every backup after the first full one stores only
    // what changed, so neither the retained count nor the disk size gives their cost: they are charged by use.
    byUse: `Backups (about $${prices.sqlBackupGib.toFixed(2)} per GB they store a month; after the first, each stores only what changed), `
      + 'network traffic and storage added by automatic increases are charged by use.'
      // Named at its price, so the choice is made knowing it (gcp-prices.ts): no fixed charge.
      + (spec.pointInTimeRecovery === true ? ` Point-in-time recovery: ${POINT_IN_TIME_RECOVERY_COST.note}` : ''),
    ...(limit === undefined ? {} : { storageGrowth: { limitGb: limit, maxStorageMonthlyUsd: maxStorage === null ? null : round2(maxStorage) } }),
  };
}

/** What every service with a domain says about the load balancer, after its own charges by use. */
export const LOAD_BALANCER_BY_USE = `Data through the load balancer is charged by use (about $${GLOBAL_PRICES.loadBalancerDataGib.toFixed(3)} per GB).`;

/**
 * A service's own cost, plus the environment's load balancer when it has a domain. Google charges
 * a project's first 5 forwarding rules together, so every environment and service with a domain in
 * the project shares that one charge (up to 2 environments: each has 2 rules).
 */
function estimateService(spec: Record<string, unknown>, region: string): ResourceCost | UnpricedResource {
  const cost = withPrivateDnsZone(spec, estimateServiceAlone(spec, region));
  const domains = Array.isArray(spec.domains) ? spec.domains.length : 0;
  if (!domains || isUnpriced(cost)) return cost;
  const monthlyUsd = round2(GLOBAL_PRICES.loadBalancerFirstRulesHour * HOURS_PER_MONTH);
  return withCdn(spec, withFirewall(spec, {
    ...cost, monthlyUsd: round2(cost.monthlyUsd + monthlyUsd),
    lines: [...cost.lines, {
      label: 'HTTPS load balancer for domains (one charge for the project, shared by all its domains)', monthlyUsd, shared: 'load_balancer',
    }],
    byUse: `${cost.byUse} ${LOAD_BALANCER_BY_USE}`,
  }));
}

/** What caching on a service's domains adds: no fixed charge, only what Cloud CDN charges by use. */
export const CDN_BY_USE = 'Caching on its domains has no fixed charge; it is charged by use: '
  + `about $${GLOBAL_PRICES.cdnCacheEgressGib.toFixed(2)} per GB served from the cache, `
  + `$${GLOBAL_PRICES.cdnCacheFillGib.toFixed(2)} per GB copied into it, `
  + `and $${GLOBAL_PRICES.cdnTenThousandLookups.toFixed(4)} per 10,000 requests it looks up.`;

function withCdn(spec: Record<string, unknown>, cost: ResourceCost): ResourceCost {
  return serviceCdn(spec) ? { ...cost, byUse: `${cost.byUse} ${CDN_BY_USE}` } : cost;
}

/** What a firewall adds by use: Cloud Armor also charges the requests its rules check. */
export const FIREWALL_BY_USE = 'Requests the firewall rules check are charged by use '
  + `(about $${GLOBAL_PRICES.cloudArmorMillionRequests.toFixed(2)} per million).`;

/**
 * A service with firewall rules adds its Cloud Armor policy and every rule of it, counted as the
 * module makes them (`firewallPolicyRuleCount`: the default rule and a rate limit's catch-all included).
 */
function withFirewall(spec: Record<string, unknown>, cost: ResourceCost): ResourceCost {
  const firewall = serviceFirewall(spec);
  if (!firewall) return cost;
  const rules = firewallPolicyRuleCount(firewall);
  const monthlyUsd = round2((GLOBAL_PRICES.cloudArmorPolicyHour + rules * GLOBAL_PRICES.cloudArmorRuleHour) * HOURS_PER_MONTH);
  return {
    ...cost, monthlyUsd: round2(cost.monthlyUsd + monthlyUsd),
    lines: [...cost.lines, { label: `Firewall rules (a Cloud Armor policy with ${rules} rules, the default rule included)`, monthlyUsd }],
    byUse: `${cost.byUse} ${FIREWALL_BY_USE}`,
  };
}

/**
 * An Internal service with callers adds the environment's private DNS zone for run.app
 * (private-service-calls.ts), one zone however many Internal services have callers.
 */
function withPrivateDnsZone(spec: Record<string, unknown>, cost: ResourceCost | UnpricedResource): ResourceCost | UnpricedResource {
  if (!serviceCallsArePrivate(spec) || isUnpriced(cost)) return cost;
  const monthlyUsd = PRIVATE_DNS_ZONE_MONTHLY_USD;
  return {
    ...cost, monthlyUsd: round2(cost.monthlyUsd + monthlyUsd),
    lines: [...cost.lines, {
      label: 'Private DNS zone for calls to Internal services (one for the environment)', monthlyUsd, shared: 'private_dns_zone',
    }],
  };
}

/** Each shared charge counted once: kept on the first resource that has it, left out of the others. */
function countSharedOnce<T extends ResourceCost | UnpricedResource>(costs: readonly T[]): T[] {
  const seen = new Set<string>();
  return costs.map(cost => {
    if (isUnpriced(cost)) return cost;
    const lines = cost.lines.filter(line => !line.shared || (!seen.has(line.shared) && Boolean(seen.add(line.shared))));
    if (lines.length === cost.lines.length) return cost;
    return { ...cost, lines, monthlyUsd: round2(lines.reduce((sum, line) => sum + line.monthlyUsd, 0)) };
  });
}

function estimateServiceAlone(spec: Record<string, unknown>, region: string): ResourceCost | UnpricedResource {
  const name = String(spec.name ?? '');
  const minInstances = wholeNumber(spec.minInstances, 0);
  // CPU always allocated: Cloud Run's instance-based billing charges CPU and memory for all the time an
  // instance runs, also between requests (https://cloud.google.com/run/docs/configuring/billing-settings).
  if (minInstances === 0) {
    const byUse = spec.cpuAlwaysAllocated === true
      ? 'CPU and memory are charged by use for all the time an instance runs, also between requests, because its CPU stays allocated.'
        + ' Cloud Run stops an instance within about 15 minutes of its last request. It scales to zero when idle.'
      : 'Requests, and CPU and memory while instances handle them, are charged by use. It scales to zero when idle.';
    return { resourceType: 'service', name, monthlyUsd: 0, lines: [], byUse };
  }
  const prices = regionPrices(region);
  if (!prices) return { resourceType: 'service', name, unpricedRegion: region };
  const cpu = Number(spec.cpuPreset) || 1;
  const memory = memoryGib(spec.memoryPreset);
  const size = `${cpu} vCPU, ${String(spec.memoryPreset ?? '512Mi')}`;
  const plural = minInstances === 1 ? '' : 's';
  if (spec.cpuAlwaysAllocated === true) {
    // Instance-based billing: the minimum instances run all month and are charged its rate for every second.
    const monthlyUsd = round2(minInstances * instanceBasedMonthly(prices, cpu, memory));
    return {
      resourceType: 'service', name, monthlyUsd,
      lines: [{ label: `${minInstances} instance${plural} kept running (${size}), CPU always allocated`, monthlyUsd }],
      byUse: 'Instances started above the minimum are charged the same way for all the time they run, also between requests, because CPU stays allocated.',
    };
  }
  const each = (cpu * prices.runIdleVcpuSecond + memory * prices.runIdleGibSecond) * SECONDS_PER_MONTH;
  const monthlyUsd = round2(minInstances * each);
  return {
    resourceType: 'service', name, monthlyUsd,
    lines: [{ label: `${minInstances} minimum instance${plural} kept warm (${size}), while idle`, monthlyUsd }],
    byUse: 'Requests, and CPU and memory while instances handle them, are charged by use.',
  };
}

/** One Cloud Run instance with instance-based billing (CPU always allocated), running a whole month. */
function instanceBasedMonthly(prices: RegionPrices, cpu: number, memory: number): number {
  return (cpu * prices.runInstanceVcpuSecond + memory * prices.runInstanceGibSecond) * SECONDS_PER_MONTH;
}

function estimateJob(spec: Record<string, unknown>): ResourceCost {
  const scheduled = typeof spec.schedule === 'string' && spec.schedule.trim() !== '';
  return {
    resourceType: 'job', name: String(spec.name ?? ''),
    monthlyUsd: scheduled ? GLOBAL_PRICES.schedulerJob : 0,
    lines: scheduled ? [{ label: 'Cloud Scheduler job (the first 3 in a billing account are free)', monthlyUsd: GLOBAL_PRICES.schedulerJob }] : [],
    byUse: 'Each run is charged by use: CPU and memory while it runs.',
  };
}

function estimateSecret(spec: Record<string, unknown>): ResourceCost {
  const stored = spec.hasValue === true || (typeof spec.version === 'string' && spec.version !== '');
  return {
    resourceType: 'secret', name: String(spec.name ?? ''),
    monthlyUsd: stored ? GLOBAL_PRICES.secretVersion : 0,
    lines: stored ? [{ label: 'Stored value (the first 6 versions in a billing account are free)', monthlyUsd: GLOBAL_PRICES.secretVersion }] : [],
    byUse: `Each version kept costs about $${GLOBAL_PRICES.secretVersion.toFixed(2)} a month; reading the value is charged by use.`,
  };
}

/** The approximate monthly cost of one resource as Soldeck would create it in `region`. */
export function estimateResourceCost(resource: CostedResource, region: string): ResourceCost | UnpricedResource {
  const spec = record(resource.spec);
  switch (resource.resourceType) {
    case 'database': return estimateDatabase(spec, region);
    case 'service': return estimateService(spec, region);
    case 'job': return estimateJob(spec);
    case 'secret': return estimateSecret(spec);
    case 'bucket':
      return {
        resourceType: 'bucket', name: String(spec.name ?? ''), monthlyUsd: 0, lines: [],
        byUse: 'Stored data, operations and network traffic are charged by use.',
      };
    case 'topic':
      return { resourceType: 'topic', name: String(spec.name ?? ''), monthlyUsd: 0, lines: [], byUse: TOPIC_BY_USE };
    case 'alert':
      // Nothing fixed today (alerts.ts): its uptime check, if any, is charged by use past a free allowance.
      return { resourceType: 'alert', name: String(spec.name ?? ''), monthlyUsd: 0, lines: [], byUse: ALERT_COST_NOTE };
  }
}

/** What a topic costs: nothing fixed, its messages by use. */
export const TOPIC_BY_USE = `Messages are charged by use: the first ${GLOBAL_PRICES.pubsubFreeGib} GB of message data a month `
  + `in a billing account are free, then about $${GLOBAL_PRICES.pubsubDeliveryTib} per TB.`;

export function isUnpriced(cost: ResourceCost | UnpricedResource): cost is UnpricedResource {
  return 'unpricedRegion' in cost;
}

/** The approximate monthly cost of several resources, and their total. */
export function estimateCosts(resources: readonly CostedResource[], region: string): CostEstimate {
  const costs = countSharedOnce(resources.map(resource => estimateResourceCost(resource, region)));
  return {
    region, pricesAsOf: GCP_PRICES_AS_OF, resources: costs,
    totalMonthlyUsd: round2(costs.reduce((sum, cost) => sum + (isUnpriced(cost) ? 0 : cost.monthlyUsd), 0)),
    incomplete: costs.some(isUnpriced),
  };
}

/** `$9`, `$1,240`, `less than $1`. Rounded to whole dollars: it is an estimate. */
export function formatUsd(amount: number): string {
  if (amount <= 0) return '$0';
  if (amount < 1) return 'less than $1';
  return `$${Math.round(amount).toLocaleString('en-US')}`;
}

/**
 * An approximate amount: `about $9`, `less than $1`, `$0`. "About" goes only before a rounded
 * figure, never before "less than". Every cost sentence builds on this one, so none reads
 * "about less than $1".
 */
export function aboutUsd(amount: number): string {
  return amount >= 1 ? `about ${formatUsd(amount)}` : formatUsd(amount);
}

/** `about $9 a month`, `less than $1 a month`, or `charged by use` for nothing fixed. */
export function formatMonthly(amount: number): string {
  return amount <= 0 ? 'charged by use' : `${aboutUsd(amount)} a month`;
}

/**
 * The earlier amount, after the new one: `was about $9 a month`, `was less than $1 a month`, or
 * `up from no fixed charge` (not "was charged by use": it is still charged by use, on top).
 */
export function formatWasMonthly(amount: number): string {
  return amount <= 0 ? 'up from no fixed charge' : `was ${formatMonthly(amount)}`;
}

/** One sentence on how far a database's storage may grow and what its disks then cost. */
export function describeStorageGrowth(cost: ResourceCost): string | null {
  const growth = cost.storageGrowth;
  if (!growth) return null;
  if (growth.limitGb === null) {
    return 'Storage increases on its own with no limit, and Cloud SQL storage can never be made smaller.';
  }
  return `Storage increases on its own up to ${growth.limitGb} GB`
    + (growth.maxStorageMonthlyUsd === null ? '.' : `: at that size the disks cost ${formatMonthly(growth.maxStorageMonthlyUsd)}.`);
}

/** Where the prices come from, for the line under an estimate. */
export function priceSourceNote(region: string): string {
  return `Approximate, from Google's list prices of ${GCP_PRICES_AS_OF} for ${region}, in US dollars. Prices differ by region. `
    + `${COST_ESTIMATE_EXCLUDES} Check with Google's pricing calculator: ${PRICING_CALCULATOR_URL}`;
}

export interface CostedPlannedResource extends CostedResource {
  id: string;
}

const KIND_LABEL: Record<CostedResourceType, string> = {
  service: 'Service', job: 'Job', database: 'Database', secret: 'Secret', bucket: 'Bucket', topic: 'Topic', alert: 'Alert',
};

function sameCost(a: ResourceCost, b: ResourceCost): boolean {
  return a.monthlyUsd === b.monthlyUsd && JSON.stringify(a.storageGrowth ?? null) === JSON.stringify(b.storageGrowth ?? null);
}

/**
 * The cost lines of a change preview: each resource whose fixed charge or storage growth the change
 * makes different (new, changed or removed), before and after, the environment's total before and after,
 * and every database whose storage grows without a limit (kept as it is, said every time).
 * `before`: the last applied resources; `after`: the resources as the change leaves them.
 * Empty when nothing has a fixed charge and nothing changes one.
 */
export function describePlanCosts(
  before: readonly CostedPlannedResource[],
  after: readonly CostedPlannedResource[],
  region: string,
  /**
   * Live disk sizes read before the plan, by database id (a replica by `<id>/<name>`). "After" already
   * uses them; "before" is brought to the same size, so storage that grew on its own is not shown as
   * caused by this change. The growth is named on its own line.
   */
  liveDiskGb: ReadonlyMap<string, number> = new Map(),
): string[] {
  const grown: string[] = [];
  const beforeAtLiveSize = before.map(resource => {
    if (resource.resourceType !== 'database') return resource;
    const spec = record(resource.spec);
    const applied = wholeNumber(spec.storageGb, 10);
    const live = liveDiskGb.get(resource.id);
    if (live === undefined || live <= applied) return resource;
    // Replicas follow their primary's disk, as the plan sets them (preserveDatabaseDiskGrowth).
    const replicas = Array.isArray(spec.readReplicas)
      ? spec.readReplicas.map(record).map(replica => ({
          ...replica,
          storageGb: Math.max(wholeNumber(replica.storageGb, applied), liveDiskGb.get(`${resource.id}/${String(replica.name ?? '')}`) ?? 0, live),
        }))
      : undefined;
    const atLive = { ...resource, spec: { ...spec, storageGb: live, ...(replicas ? { readReplicas: replicas } : {}) } };
    const [then, now] = [estimateResourceCost(resource, region), estimateResourceCost(atLive, region)];
    if (!isUnpriced(then) && !isUnpriced(now)) {
      grown.push(`Database ${String(spec.name ?? '')}: its disk grew on its own from ${applied} GB to ${live} GB before this change, `
        + `${formatUsd(now.monthlyUsd - then.monthlyUsd)} a month more than at ${applied} GB. The amounts here compare both at ${live} GB.`);
    }
    return atLive;
  });
  // The private DNS zone is the environment's, not the Internal service's that happens to carry it:
  // it gets its own line, named for itself, so a service with no fixed charge does not read as costing it.
  const ZONE = 'private_dns_zone';
  const estimated = (resources: readonly CostedPlannedResource[]) => {
    const costs = countSharedOnce(resources.map(resource => estimateResourceCost(resource, region)));
    const entries = new Map<string, ResourceCost | UnpricedResource>();
    resources.forEach((resource, index) => {
      const cost = costs[index];
      const zone = isUnpriced(cost) ? undefined : cost.lines.find(line => line.shared === ZONE);
      if (isUnpriced(cost) || !zone) {
        entries.set(resource.id, cost);
        return;
      }
      const lines = cost.lines.filter(line => line !== zone);
      entries.set(resource.id, { ...cost, lines, monthlyUsd: round2(lines.reduce((sum, line) => sum + line.monthlyUsd, 0)) });
      entries.set(ZONE, { resourceType: cost.resourceType, name: '', monthlyUsd: zone.monthlyUsd, lines: [zone], byUse: '' });
    });
    return entries;
  };
  const previous = estimated(beforeAtLiveSize);
  const next = estimated(after);
  const lines: string[] = [...grown];
  const label = (cost: ResourceCost | UnpricedResource) =>
    !isUnpriced(cost) && cost.lines[0]?.shared === ZONE ? 'Private DNS zone for calls to Internal services'
      : `${KIND_LABEL[cost.resourceType]} ${cost.name}`;
  for (const [id, cost] of next) {
    const was = previous.get(id);
    if (isUnpriced(cost)) {
      if (!was || !isUnpriced(was)) lines.push(`${label(cost)}: Soldeck has no prices for ${cost.unpricedRegion}; check Google's pricing calculator.`);
      continue;
    }
    const growth = cost.resourceType === 'database' ? describeStorageGrowth(cost) : null;
    if (!was || isUnpriced(was)) {
      // Something new with no fixed charge is still named, as charged by use, so a preview never omits a new resource's cost.
      const amount = cost.monthlyUsd > 0 ? `${formatMonthly(cost.monthlyUsd)}.` : `no fixed charge. ${cost.byUse}`;
      lines.push(`${label(cost)} (new): ${amount}${growth ? ' ' + growth : ''}`);
      continue;
    }
    // A database that had no limit keeps none: said every time, so it is never a surprise.
    const keptUnlimited = cost.storageGrowth?.limitGb === null && was.storageGrowth?.limitGb === null
      ? 'Storage increases on its own with no limit, as before. Set a storage growth limit in its settings to cap it.' : null;
    // Caching turned on adds no fixed charge, so it is named by what it charges by use.
    const cdnAdded = cost.byUse.includes(CDN_BY_USE) && !was.byUse.includes(CDN_BY_USE) ? ` ${CDN_BY_USE}` : '';
    if (sameCost(was, cost)) {
      if (keptUnlimited) lines.push(`${label(cost)}: ${keptUnlimited[0].toLowerCase()}${keptUnlimited.slice(1)}`);
      else if (cdnAdded) lines.push(`${label(cost)}: ${formatMonthly(cost.monthlyUsd)}, as before.${cdnAdded}`);
      continue;
    }
    const amount = formatMonthly(cost.monthlyUsd) === formatMonthly(was.monthlyUsd)
      ? `${formatMonthly(cost.monthlyUsd)}, as before`
      : `${formatMonthly(cost.monthlyUsd)}, ${formatWasMonthly(was.monthlyUsd)}`;
    const growthText = keptUnlimited ?? growth;
    lines.push(`${label(cost)}: ${amount}.${growthText ? ' ' + growthText : ''}${cdnAdded}`);
  }
  for (const [id, was] of previous) {
    if (next.has(id) || isUnpriced(was) || was.monthlyUsd <= 0) continue;
    lines.push(`${label(was)} (removed): its fixed charge of ${formatMonthly(was.monthlyUsd)} ends.`);
  }
  if (!lines.length) return [];
  const total = (costs: Map<string, ResourceCost | UnpricedResource>) =>
    [...costs.values()].reduce((sum, cost) => sum + (isUnpriced(cost) ? 0 : cost.monthlyUsd), 0);
  const [totalBefore, totalAfter] = [total(previous), total(next)];
  const fixed = (amount: number) => amount <= 0 ? 'none' : formatMonthly(amount);
  return [
    'Approximate monthly cost:',
    ...lines.map(line => `  ${line}`),
    `  Fixed charges of all resources in this environment: ${fixed(totalAfter)}`
      + (Math.round(totalBefore) === Math.round(totalAfter) ? '.' : `, was ${fixed(totalBefore)}.`),
    `  ${priceSourceNote(region)}`,
  ];
}

/** A resource as the cost scan reads it from Google: Cloud SQL `settings`, Cloud Run `template` fields. */
export interface ScannedCostInput {
  resourceType: CostedResourceType;
  region: string;
  metadata: Record<string, unknown>;
}

type ScannedMachine =
  | { kind: 'micro' | 'small' }
  | { kind: 'enterprise' | 'enterprisePlus'; vcpu: number; memoryGib: number };

/**
 * The machine of a Cloud SQL tier as Google names it: `db-f1-micro` and `db-g1-small` (shared core),
 * `db-custom-<vCPU>-<MiB>`, `db-n1-standard-<vCPU>` (3.75 GiB each) and `db-n1-highmem-<vCPU>` (6.5 GiB each)
 * on Enterprise edition, `db-perf-optimized-N-<vCPU>` (8 GiB each) on Enterprise Plus edition, N2 series.
 * Null for a name Soldeck has no list price for (for example the Enterprise Plus C4, C4A and C4D series).
 */
function scannedMachine(tier: string): ScannedMachine | null {
  if (tier === 'db-f1-micro') return { kind: 'micro' };
  if (tier === 'db-g1-small') return { kind: 'small' };
  let match = /^db-custom-(\d+)-(\d+)$/.exec(tier);
  if (match) return { kind: 'enterprise', vcpu: Number(match[1]), memoryGib: Number(match[2]) / 1024 };
  match = /^db-n1-(standard|highmem)-(\d+)$/.exec(tier);
  if (match) return { kind: 'enterprise', vcpu: Number(match[2]), memoryGib: Number(match[2]) * (match[1] === 'standard' ? 3.75 : 6.5) };
  match = /^db-perf-optimized-n-(\d+)$/.exec(tier);
  if (match) return { kind: 'enterprisePlus', vcpu: Number(match[1]), memoryGib: Number(match[1]) * 8 };
  return null;
}

function scannedMachineMonthly(prices: RegionPrices, machine: ScannedMachine, regional: boolean): number {
  switch (machine.kind) {
    case 'micro': return regional ? prices.sqlMicroHa : prices.sqlMicro;
    case 'small': return regional ? prices.sqlSmallHa : prices.sqlSmall;
    case 'enterprise':
      return machine.vcpu * (regional ? prices.sqlVcpuHa : prices.sqlVcpu) + machine.memoryGib * (regional ? prices.sqlMemoryGibHa : prices.sqlMemoryGib);
    case 'enterprisePlus':
      return machine.vcpu * (regional ? prices.sqlPlusVcpuHa : prices.sqlPlusVcpu)
        + machine.memoryGib * (regional ? prices.sqlPlusMemoryGibHa : prices.sqlPlusMemoryGib);
  }
}

/** `1`, `2`, `1000m` → vCPU. */
function cpuCount(value: unknown): number {
  const text = typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '';
  const milli = /^(\d+)m$/.exec(text);
  const count = milli ? Number(milli[1]) / 1000 : Number(text);
  return Number.isFinite(count) && count > 0 ? count : 1;
}

/** What the cost scan shows for one resource: an amount, or none and, when it has a fixed charge Soldeck cannot price, why. */
export interface ScannedCost {
  monthlyUsd?: number;
  /** Why there is no amount for a resource that has a fixed charge. */
  unpricedReason?: string;
}

/**
 * The fixed monthly cost of a resource the cost scan found in Google Cloud, from the same price table
 * as the forms. No amount for what is charged only by use (a service with no minimum instances, a job,
 * a bucket, a secret), so the scan shows it as billable without a made-up amount. No amount either, with
 * the reason, for a region or a Cloud SQL machine type the table has no list price for: never another
 * region's or machine's price.
 */
export function estimateScannedCost(resource: ScannedCostInput): ScannedCost {
  const metadata = resource.metadata;
  const unpricedRegion = { unpricedReason: `No amount: Soldeck has no list prices for ${resource.region}.` };
  switch (resource.resourceType) {
    case 'database': {
      const tier = String(metadata.tier ?? '').toLowerCase();
      const machine = scannedMachine(tier);
      if (!machine) return { unpricedReason: `No amount: Soldeck has no list price for the Cloud SQL machine type ${tier || '(none reported)'}.` };
      const prices = regionPrices(resource.region);
      if (!prices) return unpricedRegion;
      const regional = metadata.availabilityType === 'REGIONAL';
      const diskGb = Number(metadata.diskSizeGb);
      const disk = Number.isFinite(diskGb) && diskGb > 0 ? diskGb * storageRate(prices, regional) : 0;
      return { monthlyUsd: round2(scannedMachineMonthly(prices, machine, regional) + disk) };
    }
    case 'service': {
      const minInstances = Number(metadata.minInstances ?? 0);
      if (!Number.isFinite(minInstances) || minInstances <= 0) return {};
      const prices = regionPrices(resource.region);
      if (!prices) return unpricedRegion;
      const [cpu, memory] = [cpuCount(metadata.cpu), memoryGib(metadata.memory)];
      // CPU always allocated (instance-based billing): the minimum instances are charged its rate all month.
      const each = metadata.cpuAlwaysAllocated === true
        ? instanceBasedMonthly(prices, cpu, memory)
        : (cpu * prices.runIdleVcpuSecond + memory * prices.runIdleGibSecond) * SECONDS_PER_MONTH;
      return { monthlyUsd: round2(minInstances * each) };
    }
    case 'job':
    case 'bucket':
    case 'secret':
    case 'topic':
    case 'alert':
      return {};
  }
}

/**
 * The preview line for what a database clone costs: Cloud SQL creates a second instance with the
 * source's machine, availability and disk, charged from the minute it exists. `source` is the source as
 * the scan reads it (tier, availabilityType, diskSizeGb); `growthLimitGb` the limit the clone gets (0: none;
 * undefined: not known yet, no ceiling is named).
 */
export function describeCloneCost(source: ScannedCostInput, growthLimitGb: number | undefined): string {
  const cost = estimateScannedCost(source);
  if (cost.monthlyUsd === undefined) {
    return `Approximate cost of the clone: ${cost.unpricedReason ?? 'no amount.'} It is charged like the source database.`;
  }
  const diskGb = Number(source.metadata.diskSizeGb);
  const knownDisk = Number.isFinite(diskGb) && diskGb > 0 ? diskGb : null;
  const regional = source.metadata.availabilityType === 'REGIONAL';
  const prices = regionPrices(source.region)!;
  const ceiling = growthLimitGb === undefined || growthLimitGb === 0 || knownDisk === null ? null
    : round2(cost.monthlyUsd + (Math.max(growthLimitGb, knownDisk) - knownDisk) * storageRate(prices, regional));
  return `Approximate cost of the clone: ${formatMonthly(cost.monthlyUsd)} (${String(source.metadata.tier)}`
    + `${regional ? ', Regional HA' : ''}${knownDisk === null ? '' : `, ${knownDisk} GB disk`}), like the source.`
    + (ceiling === null ? '' : ` With its disk grown to the limit: ${formatMonthly(ceiling)}.`)
    + (growthLimitGb === 0 ? ' Its disk can grow with no limit.' : '')
    + ` ${priceSourceNote(source.region)}`;
}
