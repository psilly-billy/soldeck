/**
 * Which of Soldeck's database tiers Cloud SQL offers in a region. A tier Cloud SQL does not offer there is
 * refused before anything is created, with the tiers that are offered: otherwise the launch or change would
 * fail only when Google is asked to create the instance, after the user approved it.
 *
 * Soldeck's tiers (cost-estimate.ts `DATABASE_MACHINES`): micro is the shared-core `db-f1-micro`; small,
 * medium, large and xlarge are dedicated-core custom machines (`db-custom-1-3840`, `db-custom-2-7680`,
 * `db-custom-4-15360`, `db-custom-8-30720`), which Cloud SQL offers in every region, under the same names for
 * PostgreSQL and MySQL (Enterprise edition custom machine types: 1 or an even number of vCPUs, 0.9 to 6.5 GB
 * of memory per vCPU in multiples of 256 MB, at least 3.75 GB; every one here has 3.75 GB per vCPU).
 * Shared-core machines (`db-f1-micro`, `db-g1-small`) are not offered in some regions.
 *
 * Source: Cloud SQL's tier list for each region as Google answers it (`gcloud sql tiers list`, read on
 * 2026-12-16): `db-f1-micro` and `db-g1-small` are listed for every region in the price table
 * (gcp-prices.ts `PRICED_REGIONS`) except the ones below. Google documents that shared-core machine types are
 * not available in every region (Cloud SQL for PostgreSQL, "Machine series overview"). A region outside the
 * price table is not checked here: Google's own answer at create time still applies there.
 */
import { databaseTiers } from './managed-extras';

export type DatabaseTier = typeof databaseTiers[number];

/** Regions of the price table where Cloud SQL offers no shared-core machine, so no micro database. */
export const NO_SHARED_CORE_REGIONS: readonly string[] = ['asia-southeast4', 'us-west8'];

/** The tiers Cloud SQL offers in `region`, in Soldeck's order. */
export function databaseTiersIn(region: string): readonly DatabaseTier[] {
  return NO_SHARED_CORE_REGIONS.includes(region) ? databaseTiers.filter(tier => tier !== 'micro') : databaseTiers;
}

/** Why `tier` cannot be created in `region`, naming the tiers that can; null when it can. */
export function databaseTierProblem(tier: DatabaseTier, region: string): string | null {
  const offered = databaseTiersIn(region);
  if (offered.includes(tier)) return null;
  return `Cloud SQL does not offer the ${tier} database tier in ${region}: it has no shared-core machines there. `
    + `Choose ${offered.slice(0, -1).join(', ')} or ${offered.at(-1)}.`;
}
