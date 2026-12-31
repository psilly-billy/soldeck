/**
 * Google Cloud list prices in US dollars, bundled with Soldeck for its approximate monthly cost
 * (cost-estimate.ts). Read by hand from Google's public pricing pages on the date below:
 * https://cloud.google.com/sql/pricing (Cloud SQL for MySQL and PostgreSQL, monthly prices: Enterprise
 * edition shared-core and general-purpose, Enterprise Plus edition N2 machine series; HA prices for
 * Regional instances), https://cloud.google.com/run/pricing (services with
 * request-based billing, idle minimum instances; services with instance-based billing, CPU and memory),
 * https://cloud.google.com/secret-manager/pricing and
 * https://cloud.google.com/scheduler/pricing. No discounts, committed use or free allowances.
 *
 * Cloud Run's idle rate depends on the region's pricing tier (Tier 1: 0.0000025, Tier 2: 0.0000035 per
 * vCPU-second and per GiB-second), and so does its instance-based rate, which Google charges for every
 * second an instance with CPU always allocated runs (Tier 1: 0.000018 per vCPU-second and 0.000002 per
 * GiB-second; Tier 2: 0.0000216 and 0.0000024; read 2026-12-18, from the page's table for each region).
 * The instance-based free allowance (240,000 vCPU-seconds and 450,000 GiB-seconds a month, per billing
 * account) is left out, as every free allowance is. The tier of each region is the one Cloud Run's
 * locations page lists (https://cloud.google.com/run/docs/locations). The pricing page's own tables give africa-south1 Tier 1
 * prices, and the locations page lists it as Tier 2; Tier 2 is used, for both rates.
 * asia-southeast4 and us-west8 are not on the locations page; their tier is the pricing page's.
 *
 * To refresh: read the same tables again, replace the rows and the date, and run the cost tests
 * (they check every region Soldeck offers and every database size has a price). docs/adr/0011.
 */
export const GCP_PRICES_AS_OF = '2026-12-10';

/** Hours in a month, as Google's pricing pages count them. */
export const HOURS_PER_MONTH = 730;

export interface RegionPrices {
  /** Cloud SQL shared-core db-f1-micro, a month (zonal, Regional HA). */
  sqlMicro: number; sqlMicroHa: number;
  /** Cloud SQL dedicated-core vCPU, a month (zonal, Regional HA). */
  sqlVcpu: number; sqlVcpuHa: number;
  /** Cloud SQL memory, per GiB a month (zonal, Regional HA). */
  sqlMemoryGib: number; sqlMemoryGibHa: number;
  /** Cloud SQL SSD storage, per GiB a month (zonal, Regional HA). */
  sqlSsdGib: number; sqlSsdGibHa: number;
  /** Cloud SQL backups, per GiB used a month. */
  sqlBackupGib: number;
  /** Cloud Run service with request-based billing: an idle minimum instance, per vCPU-second and per GiB-second. */
  runIdleVcpuSecond: number; runIdleGibSecond: number;
  /** Cloud SQL shared-core db-g1-small, a month (zonal, Regional HA). */
  sqlSmall: number; sqlSmallHa: number;
  /** Cloud SQL Enterprise Plus, N2 machine series (db-perf-optimized-N-*): vCPU a month, memory per GiB a month (zonal, Regional HA). */
  sqlPlusVcpu: number; sqlPlusVcpuHa: number; sqlPlusMemoryGib: number; sqlPlusMemoryGibHa: number;
  /**
   * Cloud Run service with instance-based billing (CPU always allocated): an instance for every second it
   * runs, per vCPU-second and per GiB-second (added 2026-12-18).
   */
  runInstanceVcpuSecond: number; runInstanceGibSecond: number;
}

/** Prices that are the same in every region. */
export const GLOBAL_PRICES = {
  /** Secret Manager, one active secret version a month (the first 6 in a billing account are free). */
  secretVersion: 0.06,
  /** Cloud Scheduler, one job a month (the first 3 in a billing account are free). */
  schedulerJob: 0.1,
  /**
   * Artifact Registry storage, per GiB a month (the page lists $0.000136986 per GiB-hour, which is
   * $0.10 over 730 hours), for standard and remote repositories alike; https://cloud.google.com/artifact-registry/pricing.
   */
  artifactRegistryGib: 0.1,
  /** Artifact Registry storage free each month, per billing account, in GiB. */
  artifactRegistryFreeGib: 0.5,
  /**
   * A global external Application Load Balancer, per hour: the first 5 forwarding rules of a project
   * cost this together (each further rule $0.01 an hour). Soldeck makes 2 per environment with a
   * domain. The address is free while a forwarding rule uses it, and Google-managed certificates are
   * free. Read 2026-12-28 from https://cloud.google.com/load-balancing/pricing and
   * https://cloud.google.com/vpc/network-pricing.
   */
  loadBalancerFirstRulesHour: 0.025,
  /** Data the load balancer processes, in and out, per GiB (same pages, same date). */
  loadBalancerDataGib: 0.008,
  /**
   * Cloud Armor Standard (pay as you go), per hour: one security policy, and one rule of a policy
   * ($5 and $1 over 730 hours). The page lists no free allowance for Standard. Read 2026-12-31 from
   * https://cloud.google.com/armor/pricing.
   */
  cloudArmorPolicyHour: 0.006849315,
  cloudArmorRuleHour: 0.001369863,
  /** Requests a global Cloud Armor policy checks, per million (same page, same date). */
  cloudArmorMillionRequests: 0.75,
  /**
   * Cloud CDN has no fixed charge: data it serves from its cache, per GiB, for the first 10 TiB a
   * month to North America or Europe; filling its cache within North America or Europe, per GiB; and
   * cache lookups, per 10,000 requests. Read 2026-12-31 from https://cloud.google.com/cdn/pricing.
   */
  cdnCacheEgressGib: 0.08,
  cdnCacheFillGib: 0.01,
  cdnTenThousandLookups: 0.0075,
  /**
   * Pub/Sub message delivery, per TiB, after the free allowance. A topic and its subscriptions have no
   * fixed charge. From https://cloud.google.com/pubsub/pricing.
   */
  pubsubDeliveryTib: 40,
  /** Pub/Sub message delivery free each month, per billing account, in GiB (same page). */
  pubsubFreeGib: 10,
  /**
   * A Cloud DNS managed zone, a month, for the first 25 zones of a billing account (the page lists
   * $0.000273973 per hour; its own examples count $0.20 a zone a month), charged whether or not the
   * zone is queried. Queries are charged by use and there is no free tier. Read 2026-12-30 from
   * https://cloud.google.com/dns/pricing.
   */
  dnsManagedZone: 0.2,
  /**
   * Cloud Monitoring uptime checks, per 1,000 runs, after the free allowance; a check from three
   * places runs three times each period. Read 2026-12-30 from https://cloud.google.com/stackdriver/pricing.
   */
  uptimeCheckThousandRuns: 0.3,
  /** Uptime check runs free each month, per project (same page, same date). */
  uptimeCheckFreeRuns: 1_000_000,
  /**
   * What Google plans to charge per condition of an alert policy a month, "starting no sooner than
   * September 1, 2027"; policies on uptime metrics are not charged (same page, same date). Nothing
   * is charged for alert policies before then.
   */
  alertConditionMonthFrom2027: 0.35,
} as const;

/**
 * What point-in-time recovery adds to a Cloud SQL database's monthly bill, read from Google's
 * "Restore an instance" page (https://cloud.google.com/sql/docs/postgres/backup-recovery/restore,
 * "Log storage for point-in-time recovery") on the date above: since 9 January 2023 a new instance
 * with point-in-time recovery keeps its write-ahead logs in Cloud Storage, in the instance's region,
 * for up to 7 days (Enterprise edition), at no additional cost per instance. The instance also keeps a
 * smaller number of copies of those logs on its own disk, which is charged as the disk already is.
 * Point-in-time recovery needs automated backups, which are charged by the GB they store.
 */
export const POINT_IN_TIME_RECOVERY_COST = {
  /** Fixed extra charge, US dollars a month. */
  monthlyUsd: 0,
  /** One plain sentence for the form and the estimate. */
  note: 'Google keeps the recovery logs at no extra charge. A few copies also stay on the database disk, which is charged as it already is.',
} as const;

type Row = [
  number, number, number, number, number, number, number, number, number, number, number,
  number, number, number, number, number, number, number, number,
];

/** Columns in the order of `RegionPrices`. */
const ROWS: Record<string, Row> = {
  'africa-south1': [7.665, 15.33, 30.149, 60.298, 5.11, 10.22, 0.17, 0.34, 0.08, 0.0000035, 0.0000035, 25.55, 51.1, 39.201, 78.402, 6.643, 13.286, 0.0000216, 0.0000024],
  'asia-east1': [7.665, 15.33, 30.149, 60.298, 5.11, 10.22, 0.17, 0.34, 0.08, 0.0000025, 0.0000025, 25.55, 51.1, 39.201, 78.402, 6.643, 13.286, 0.000018, 0.000002],
  'asia-east2': [11.534, 22.995, 45.26, 90.447, 7.665, 15.33, 0.255, 0.51, 0.12, 0.0000035, 0.0000035, 38.325, 76.65, 58.765, 117.603, 10.001, 19.929, 0.0000216, 0.0000024],
  'asia-northeast1': [10.22, 19.929, 39.201, 78.402, 6.643, 13.286, 0.221, 0.442, 0.104, 0.0000025, 0.0000025, 33.58, 66.43, 50.954, 101.908, 8.614, 17.301, 0.000018, 0.000002],
  'asia-northeast2': [10.001, 19.929, 39.201, 78.402, 6.643, 13.286, 0.221, 0.442, 0.104, 0.0000025, 0.0000025, 33.215, 66.43, 50.954, 101.908, 8.614, 17.301, 0.000018, 0.000002],
  'asia-northeast3': [10.001, 19.929, 39.201, 78.402, 6.643, 13.286, 0.221, 0.442, 0.104, 0.0000035, 0.0000035, 33.215, 66.43, 50.954, 101.908, 8.614, 17.301, 0.0000216, 0.0000024],
  'asia-south1': [9.198, 18.396, 36.208, 72.343, 6.132, 12.264, 0.204, 0.408, 0.096, 0.0000025, 0.0000025, 30.66, 61.32, 47.012, 94.097, 7.957, 15.914, 0.000018, 0.000002],
  'asia-south2': [9.198, 18.396, 36.208, 72.343, 6.132, 12.264, 0.204, 0.408, 0.096, 0.0000035, 0.0000035, 30.66, 61.32, 47.012, 94.097, 7.957, 15.914, 0.0000216, 0.0000024],
  'asia-southeast1': [10.731, 21.462, 42.194, 84.388, 7.154, 14.308, 0.238, 0.476, 0.112, 0.0000035, 0.0000035, 35.77, 71.54, 54.896, 109.719, 9.271, 18.615, 0.0000216, 0.0000024],
  'asia-southeast2': [10.001, 19.929, 39.201, 78.402, 6.643, 13.286, 0.221, 0.442, 0.104, 0.0000035, 0.0000035, 33.215, 66.43, 50.954, 101.908, 8.614, 17.301, 0.0000216, 0.0000024],
  'asia-southeast3': [8.04825, 16.0965, 31.65645, 63.3129, 5.3655, 10.731, 0.1785, 0.357, 0.084, 0.0000025, 0.0000025, 26.8275, 53.655, 41.16105, 82.3221, 6.97515, 13.9503, 0.000018, 0.000002],
  'asia-southeast4': [8.04825, 16.0965, 31.65645, 63.3129, 5.3655, 10.731, 0.1785, 0.357, 0.084, 0.0000025, 0.0000025, 26.8275, 53.655, 41.16105, 82.3221, 6.97515, 13.9503, 0.000018, 0.000002],
  'australia-southeast1': [10.366, 20.732, 40.734, 81.395, 6.935, 13.797, 0.2295, 0.459, 0.108, 0.0000035, 0.0000035, 34.529, 68.985, 52.925, 105.85, 8.979, 17.958, 0.0000216, 0.0000024],
  'australia-southeast2': [10.366, 20.732, 40.734, 81.395, 6.935, 13.797, 0.2295, 0.459, 0.108, 0.0000035, 0.0000035, 34.529, 68.985, 52.925, 105.85, 8.979, 17.958, 0.0000216, 0.0000024],
  'europe-central2': [9.198, 18.396, 36.208, 72.343, 6.132, 12.264, 0.204, 0.408, 0.096, 0.0000035, 0.0000035, 30.66, 61.32, 47.012, 94.097, 7.957, 15.914, 0.0000216, 0.0000024],
  'europe-north1': [8.468, 16.863, 33.142, 66.357, 5.621, 11.242, 0.187, 0.374, 0.088, 0.0000025, 0.0000025, 28.105, 56.21, 43.143, 86.213, 7.3, 14.6, 0.000018, 0.000002],
  'europe-north2': [8.03, 16.133, 31.682, 63.291, 5.402, 10.731, 0.1785, 0.357, 0.084, 0.0000025, 0.0000025, 26.864, 53.655, 41.172, 82.271, 7.008, 13.943, 0.000018, 0.000002],
  'europe-southwest1': [9.198, 18.396, 36.208, 72.343, 6.132, 12.264, 0.204, 0.408, 0.096, 0.0000025, 0.0000025, 30.66, 61.32, 47.012, 94.097, 7.957, 15.914, 0.000018, 0.000002],
  'europe-west1': [7.665, 15.33, 30.149, 60.298, 5.11, 10.22, 0.17, 0.34, 0.08, 0.0000025, 0.0000025, 25.55, 51.1, 39.201, 78.402, 6.643, 13.286, 0.000018, 0.000002],
  'europe-west10': [11.826, 23.579, 46.428, 92.856, 7.884, 15.768, 0.2618, 0.5236, 0.1232, 0.0000035, 0.0000035, 39.347, 78.694, 60.371, 120.742, 10.22, 20.44, 0.0000216, 0.0000024],
  'europe-west12': [9.198, 18.396, 36.208, 72.343, 6.132, 12.264, 0.204, 0.408, 0.096, 0.0000035, 0.0000035, 30.66, 61.32, 47.012, 94.097, 7.957, 15.914, 0.0000216, 0.0000024],
  'europe-west2': [9.198, 18.396, 36.208, 72.343, 6.132, 12.264, 0.204, 0.408, 0.096, 0.0000035, 0.0000035, 30.66, 61.32, 47.012, 94.097, 7.957, 15.914, 0.0000216, 0.0000024],
  'europe-west3': [9.198, 18.396, 36.208, 72.343, 6.132, 12.264, 0.204, 0.408, 0.096, 0.0000035, 0.0000035, 30.66, 61.32, 47.012, 94.097, 7.957, 15.914, 0.0000216, 0.0000024],
  'europe-west4': [8.468, 16.863, 33.142, 66.357, 5.621, 11.242, 0.187, 0.374, 0.088, 0.0000025, 0.0000025, 28.105, 56.21, 43.143, 86.213, 7.3, 14.6, 0.000018, 0.000002],
  'europe-west6': [10.001, 19.929, 39.201, 78.402, 6.643, 13.286, 0.221, 0.442, 0.104, 0.0000035, 0.0000035, 33.215, 66.43, 50.954, 101.908, 8.614, 17.301, 0.0000216, 0.0000024],
  'europe-west8': [8.906, 17.812, 34.967, 69.934, 5.913, 11.826, 0.1972, 0.3944, 0.0928, 0.0000025, 0.0000025, 29.638, 59.276, 45.479, 90.958, 7.738, 15.403, 0.000018, 0.000002],
  'europe-west9': [8.906, 17.812, 34.967, 69.934, 5.913, 11.826, 0.1972, 0.3944, 0.0928, 0.0000025, 0.0000025, 29.638, 59.276, 45.479, 90.958, 7.738, 15.403, 0.000018, 0.000002],
  'me-central1': [9.312975, 18.615, 36.646, 73.292, 6.205, 12.41, 0.2066, 0.4131, 0.0972, 0.0000035, 0.0000035, 31.025, 62.123, 47.596, 95.265, 8.103, 16.133, 0.0000216, 0.0000024],
  'me-central2': [12.264, 24.528, 48.253, 96.506, 8.176, 16.352, 0.272, 0.544, 0.128, 0.0000035, 0.0000035, 40.88, 81.76, 62.707, 125.414, 10.658, 21.243, 0.0000216, 0.0000024],
  'me-west1': [8.468, 16.863, 33.142, 66.357, 5.621, 11.242, 0.187, 0.374, 0.088, 0.0000025, 0.0000025, 28.105, 56.21, 43.143, 86.213, 7.3, 14.6, 0.000018, 0.000002],
  'northamerica-northeast1': [8.468, 16.863, 33.142, 66.357, 5.621, 11.242, 0.187, 0.374, 0.088, 0.0000035, 0.0000035, 28.105, 56.21, 43.143, 86.213, 7.3, 14.6, 0.0000216, 0.0000024],
  'northamerica-northeast2': [8.468, 16.863, 33.142, 66.357, 5.621, 11.242, 0.187, 0.374, 0.088, 0.0000035, 0.0000035, 28.105, 56.21, 43.143, 86.213, 7.3, 14.6, 0.0000216, 0.0000024],
  'northamerica-south1': [8.322, 16.717, 32.86241, 65.7, 5.548, 11.169, 0.1853, 0.3706, 0.0872, 0.0000025, 0.0000025, 27.886, 55.699, 42.705, 85.41, 7.227, 14.454, 0.000018, 0.000002],
  'southamerica-east1': [11.534, 22.995, 45.26, 90.447, 7.665, 15.33, 0.255, 0.51, 0.12, 0.0000035, 0.0000035, 38.325, 76.65, 58.765, 117.603, 10.001, 19.929, 0.0000216, 0.0000024],
  'southamerica-west1': [10.731, 21.462, 42.194, 84.388, 7.154, 14.308, 0.238, 0.476, 0.112, 0.0000035, 0.0000035, 35.77, 71.54, 54.896, 109.719, 9.271, 18.615, 0.0000216, 0.0000024],
  'us-central1': [7.665, 15.33, 30.149, 60.298, 5.11, 10.22, 0.17, 0.34, 0.08, 0.0000025, 0.0000025, 25.55, 51.1, 39.201, 78.402, 6.643, 13.286, 0.000018, 0.000002],
  'us-east1': [7.665, 15.33, 30.149, 60.298, 5.11, 10.22, 0.17, 0.34, 0.08, 0.0000025, 0.0000025, 25.55, 51.1, 39.201, 78.402, 6.643, 13.286, 0.000018, 0.000002],
  'us-east4': [8.176, 16.425, 32.266, 64.532, 5.475, 10.95, 0.1819, 0.3638, 0.0856, 0.0000025, 0.0000025, 27.375, 54.677, 41.902, 83.877, 7.081, 14.235, 0.000018, 0.000002],
  'us-east5': [7.665, 15.33, 30.149, 60.298, 5.11, 10.22, 0.17, 0.34, 0.08, 0.0000025, 0.0000025, 25.55, 51.1, 39.201, 78.402, 6.643, 13.286, 0.000018, 0.000002],
  'us-south1': [9.198, 18.396, 36.208, 72.343, 6.132, 12.264, 0.204, 0.408, 0.096, 0.0000025, 0.0000025, 30.66, 61.32, 47.012, 94.097, 7.957, 15.914, 0.000018, 0.000002],
  'us-west1': [7.665, 15.33, 30.149, 60.298, 5.11, 10.22, 0.17, 0.34, 0.08, 0.0000025, 0.0000025, 25.55, 51.1, 39.201, 78.402, 6.643, 13.286, 0.000018, 0.000002],
  'us-west2': [9.198, 18.396, 36.208, 72.343, 6.132, 12.264, 0.204, 0.408, 0.096, 0.0000035, 0.0000035, 30.66, 61.32, 47.012, 94.097, 7.957, 15.914, 0.0000216, 0.0000024],
  'us-west3': [9.198, 18.396, 36.208, 72.343, 6.132, 12.264, 0.204, 0.408, 0.096, 0.0000035, 0.0000035, 30.66, 61.32, 47.012, 94.097, 7.957, 15.914, 0.0000216, 0.0000024],
  'us-west4': [8.176, 16.425, 32.266, 64.532, 5.475, 10.95, 0.1819, 0.3638, 0.0856, 0.0000035, 0.0000035, 27.375, 54.677, 41.902, 83.877, 7.081, 14.235, 0.0000216, 0.0000024],
  'us-west8': [7.665, 15.33, 30.149, 60.298, 5.11, 10.22, 0.17, 0.34, 0.08, 0.0000025, 0.0000025, 25.55, 51.1, 39.201, 78.402, 6.643, 13.286, 0.000018, 0.000002],
};

/** Prices for a region, or null when Soldeck has no prices for it. */
export function regionPrices(region: string): RegionPrices | null {
  const row = Object.prototype.hasOwnProperty.call(ROWS, region) ? ROWS[region] : undefined;
  if (!row) return null;
  const [sqlMicro, sqlMicroHa, sqlVcpu, sqlVcpuHa, sqlMemoryGib, sqlMemoryGibHa, sqlSsdGib, sqlSsdGibHa, sqlBackupGib,
    runIdleVcpuSecond, runIdleGibSecond, sqlSmall, sqlSmallHa, sqlPlusVcpu, sqlPlusVcpuHa, sqlPlusMemoryGib, sqlPlusMemoryGibHa,
    runInstanceVcpuSecond, runInstanceGibSecond] = row;
  return { sqlMicro, sqlMicroHa, sqlVcpu, sqlVcpuHa, sqlMemoryGib, sqlMemoryGibHa, sqlSsdGib, sqlSsdGibHa, sqlBackupGib,
    runIdleVcpuSecond, runIdleGibSecond, sqlSmall, sqlSmallHa, sqlPlusVcpu, sqlPlusVcpuHa, sqlPlusMemoryGib, sqlPlusMemoryGibHa,
    runInstanceVcpuSecond, runInstanceGibSecond };
}

/** Every region with prices. */
export const PRICED_REGIONS: readonly string[] = Object.keys(ROWS);
