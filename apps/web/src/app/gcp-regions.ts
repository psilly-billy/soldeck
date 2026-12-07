/** Regions offered as a project's default region (where new services and databases go). */
export const GCP_REGIONS = [
  {
    group: 'Europe',
    regions: [
      { id: 'europe-west1', label: 'europe-west1 (Belgium)' },
      { id: 'europe-west2', label: 'europe-west2 (London)' },
      { id: 'europe-west3', label: 'europe-west3 (Frankfurt)' },
      { id: 'europe-west4', label: 'europe-west4 (Netherlands)' },
      { id: 'europe-west6', label: 'europe-west6 (Zurich)' },
      { id: 'europe-central2', label: 'europe-central2 (Warsaw)' },
      { id: 'europe-north1', label: 'europe-north1 (Finland)' },
    ],
  },
  {
    group: 'North America',
    regions: [
      { id: 'us-central1', label: 'us-central1 (Iowa)' },
      { id: 'us-east1', label: 'us-east1 (South Carolina)' },
      { id: 'us-east4', label: 'us-east4 (Northern Virginia)' },
      { id: 'us-west1', label: 'us-west1 (Oregon)' },
      { id: 'us-west4', label: 'us-west4 (Las Vegas)' },
      { id: 'northamerica-northeast1', label: 'northamerica-northeast1 (Montreal)' },
    ],
  },
  {
    group: 'Asia-Pacific and other',
    regions: [
      { id: 'asia-east1', label: 'asia-east1 (Taiwan)' },
      { id: 'asia-northeast1', label: 'asia-northeast1 (Tokyo)' },
      { id: 'asia-southeast1', label: 'asia-southeast1 (Singapore)' },
      { id: 'australia-southeast1', label: 'australia-southeast1 (Sydney)' },
      { id: 'me-central1', label: 'me-central1 (Doha)' },
      { id: 'southamerica-east1', label: 'southamerica-east1 (Sao Paulo)' },
    ],
  },
] as const;

export const DEFAULT_REGION = 'europe-west1';
const REGION_KEY = 'soldeck-default-region';
const KNOWN = new Set<string>(GCP_REGIONS.flatMap(group => group.regions.map(region => region.id)));

/** The region the user chose last time (kept in this browser), or the default. */
export function rememberedRegion(): string {
  try {
    const saved = window.localStorage.getItem(REGION_KEY);
    return saved && KNOWN.has(saved) ? saved : DEFAULT_REGION;
  } catch {
    return DEFAULT_REGION;
  }
}

export function rememberRegion(region: string): void {
  try {
    window.localStorage.setItem(REGION_KEY, region);
  } catch {
    // Not remembered: the default is offered next time.
  }
}

/** A Google project name as a Soldeck name: letters, numbers, spaces and `._()-`, at most 80. */
export function soldeckProjectName(displayName: string, projectId: string): string {
  const cleaned = displayName.replace(/[^\p{L}\p{M}\p{N} ._()-]+/gu, ' ').replace(/\s+/g, ' ').trim()
    .replace(/^[^\p{L}\p{M}\p{N}]+/u, '').slice(0, 80).trim();
  return cleaned || projectId;
}
