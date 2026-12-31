/**
 * "Are you sure?" for a change that costs a lot (the `high_cost` warning, overrides.ts).
 *
 * Soldeck's own estimate (cost-estimate.ts) decides: a change whose estimated fixed charges rise by
 * more than the install's amount (Settings, default $100 a month), or that lets a database's storage
 * grow with no limit, is asked about before anything is recorded, in every environment and also when
 * the environment does not review its changes. Asked from the request, so the form, a Blueprint, a
 * Deploy and a bare API call all get the same question with the same numbers.
 */
import {
  aboutUsd, databaseStorageGrowthLimit, estimateResourceCost, estimateScannedCost, formatMonthly, formatUsd, formatWasMonthly, isUnpriced,
  type CostedResource, type ResourceCost, type ScannedCostInput, type UnpricedResource,
} from './cost-estimate';
import type { OverridableWarning } from './overrides';

/**
 * The amount Soldeck asks above when nobody changed it in Settings, in US dollars a month.
 * A solo developer's small things stay below it (a micro or small database, a few warm Cloud Run
 * instances, every job, secret and bucket); a medium database, a Regional (HA) one, or many warm
 * instances go above it. A setting, so each install picks its own.
 */
export const DEFAULT_COST_CONFIRMATION_USD = 100;
/** The largest amount Settings accepts, so a typo never turns the question off by accident. */
export const MAX_COST_CONFIRMATION_USD = 100_000;

export class InvalidCostConfirmationSetting extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = 'InvalidCostConfirmationSetting';
  }
}

/** The amount from a request body: a whole number of US dollars from 0 to the maximum. */
export function parseCostConfirmationUsd(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_COST_CONFIRMATION_USD) {
    throw new InvalidCostConfirmationSetting(
      `Enter a whole number of US dollars from 0 to ${MAX_COST_CONFIRMATION_USD.toLocaleString('en-US')}.`);
  }
  return value;
}

/** One resource of a change: as it is now in Google Cloud (null: new), and as the change leaves it. */
export interface CostedChange {
  before: CostedResource | null;
  after: CostedResource;
}

const KIND: Record<CostedResource['resourceType'], string> = {
  service: 'service', job: 'job', database: 'database', secret: 'secret', bucket: 'bucket', topic: 'topic', alert: 'alert',
};

function priced(resource: CostedResource | null, region: string): ResourceCost | null {
  if (!resource) return null;
  const cost = estimateResourceCost(resource, region);
  return isUnpriced(cost) ? null : cost;
}

/** The settings that make up a resource's fixed charges: an edit that changes none of them changes no charge. */
function costShape(resource: CostedResource): string {
  const spec = (resource.spec && typeof resource.spec === 'object' ? resource.spec : {}) as Record<string, unknown>;
  const keys = resource.resourceType === 'database' ? ['tierPreset', 'availabilityType', 'storageGb', 'readReplicas']
    // CPU always allocated prices the minimum instances at the instance-based rate instead of the idle one.
    : resource.resourceType === 'service' ? ['minInstances', 'cpuPreset', 'memoryPreset', 'cpuAlwaysAllocated'] : [];
  return JSON.stringify(keys.map(key => spec[key] ?? null));
}

/** The storage growth limit of a database (null: none), read from its settings, so it is known also without a price. */
function growthLimit(resource: CostedResource | null): number | null | undefined {
  return resource?.resourceType === 'database' ? databaseStorageGrowthLimit(resource.spec) : undefined;
}

function round2(value: number) {
  return Math.round(value * 100) / 100;
}

function thresholdSentence(thresholdUsd: number) {
  return thresholdUsd === 0
    ? 'Soldeck asks before any change that adds a fixed monthly charge (the amount is set to $0 in Settings).'
    : `Soldeck asks before any change that adds more than ${formatUsd(thresholdUsd)} a month (you can change this amount in Settings).`;
}

const ESTIMATE_NOTE = 'This is an estimate from Google\'s list prices, not a bill.';

/**
 * The `high_cost` warning of a change, or null when it needs none. A resource with a fixed charge
 * that Soldeck has no price for (a region missing from the price table) is asked about too, saying
 * the cost cannot be estimated, unless the change leaves what makes up its charge as it was. Storage
 * that grows with no limit is asked about whether or not there is a price.
 */
export function costConfirmationWarning(changes: readonly CostedChange[], region: string, thresholdUsd: number): OverridableWarning | null {
  let increase = 0;
  const raised: string[] = [];
  const unlimited: string[] = [];
  const unpriced: UnpricedResource[] = [];
  for (const { before, after } of changes) {
    // Asked when the change starts it (a new database, or a limit removed): one that already had no limit was asked then.
    if (growthLimit(after) === null && (before === null || growthLimit(before) !== null)) {
      unlimited.push(String((after.spec as { name?: unknown } | null)?.name ?? ''));
    }
    const cost = estimateResourceCost(after, region);
    if (isUnpriced(cost)) {
      if (!before || costShape(before) !== costShape(after)) unpriced.push(cost);
      continue;
    }
    const next = cost;
    const previous = priced(before, region);
    const was = previous?.monthlyUsd ?? 0;
    if (next.monthlyUsd > was) {
      increase += next.monthlyUsd - was;
      raised.push(`the ${KIND[next.resourceType]} ${next.name}: ${formatMonthly(next.monthlyUsd)}`
        + (previous ? `, ${formatWasMonthly(was)}` : ' (new)'));
    }
  }
  increase = round2(increase);
  const expensive = increase > thresholdUsd;
  if (!expensive && !unlimited.length && !unpriced.length) return null;
  const parts: string[] = [];
  if (expensive) {
    parts.push(`This change adds ${aboutUsd(increase)} a month in fixed charges: ${raised.join('; ')}.`);
  }
  for (const cost of unpriced) {
    parts.push(`The ${KIND[cost.resourceType]} ${cost.name} has a fixed monthly charge, but Soldeck has no price for this region `
      + `(${cost.unpricedRegion}), so it can't estimate the cost. Check Google's pricing calculator before you go on.`);
  }
  if (unlimited.length) {
    parts.push(`The storage of the database${unlimited.length === 1 ? '' : 's'} ${unlimited.join(', ')} increases on its own with no limit, `
      + 'and Cloud SQL storage can never be made smaller. Set a storage growth limit to cap what the disks can cost.');
  }
  if (expensive) parts.push(thresholdSentence(thresholdUsd));
  parts.push(ESTIMATE_NOTE);
  return { code: 'high_cost', message: parts.join(' ') };
}

/**
 * The `high_cost` warning of a database clone: a second instance like the source, charged from the
 * minute it exists. `growthLimitGb` 0: the clone's storage grows with no limit.
 */
export function cloneCostConfirmationWarning(source: ScannedCostInput, growthLimitGb: number | undefined, thresholdUsd: number,
  cloneName: string): OverridableWarning | null {
  const { monthlyUsd } = estimateScannedCost(source);
  const expensive = monthlyUsd !== undefined && monthlyUsd > thresholdUsd;
  const unlimited = growthLimitGb === 0;
  if (!expensive && !unlimited) return null;
  const parts: string[] = [];
  if (expensive) parts.push(`The clone ${cloneName} is a second database charged like its source: ${formatMonthly(monthlyUsd)} in fixed charges.`);
  if (unlimited) {
    parts.push(`The storage of ${cloneName} increases on its own with no limit, and Cloud SQL storage can never be made smaller.`);
  }
  if (expensive) parts.push(thresholdSentence(thresholdUsd));
  parts.push(ESTIMATE_NOTE);
  return { code: 'high_cost', message: parts.join(' ') };
}
