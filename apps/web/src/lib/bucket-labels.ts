/**
 * Plain words for the Cloud Storage values a bucket's Overview shows, instead of the raw API
 * enums ("STANDARD", "enforced", "inherited", "multi-region").
 */
const STORAGE_CLASS_LABELS: Record<string, string> = {
  STANDARD: 'Standard',
  NEARLINE: 'Nearline (read about once a month)',
  COLDLINE: 'Coldline (read about once a quarter)',
  ARCHIVE: 'Archive (read rarely)',
  MULTI_REGIONAL: 'Standard (multi-region, legacy)',
  REGIONAL: 'Standard (regional, legacy)',
  DURABLE_REDUCED_AVAILABILITY: 'Reduced availability (legacy)',
};

const PUBLIC_ACCESS_LABELS: Record<string, string> = {
  enforced: 'On: nothing in this bucket can be public',
  inherited: 'Follows the project setting',
  unspecified: 'Follows the project setting',
};

const LOCATION_TYPE_LABELS: Record<string, string> = {
  region: 'single region',
  'dual-region': 'two regions',
  'multi-region': 'multiple regions',
};

function sentence(raw: string): string {
  const words = raw.replace(/[_-]+/g, ' ').trim().toLowerCase();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : raw;
}

export function storageClassLabel(value: string | null | undefined): string {
  if (!value) return 'Unknown';
  return STORAGE_CLASS_LABELS[value.toUpperCase()] ?? sentence(value);
}

export function publicAccessPreventionLabel(value: string | null | undefined): string {
  if (!value) return PUBLIC_ACCESS_LABELS.inherited;
  return PUBLIC_ACCESS_LABELS[value.toLowerCase()] ?? sentence(value);
}

export function locationTypeLabel(value: string | null | undefined): string | null {
  if (!value) return null;
  return LOCATION_TYPE_LABELS[value.toLowerCase()] ?? value.toLowerCase();
}
