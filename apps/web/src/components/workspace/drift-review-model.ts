import type {
  DriftClassification, DriftCorrelation, DriftKind, DriftResourceSnapshot, DriftReviewStatus, JsonValue,
} from '@soldeck/core';
import type { Tone } from './model';

export const DRIFT_STATUS_LABEL: Record<DriftReviewStatus, string> = {
  open: 'Open',
  acknowledged: 'Acknowledged',
  investigating: 'Investigating',
  resolved: 'Resolved',
};

export const DRIFT_STATUS_TONE: Record<DriftReviewStatus, Tone> = {
  open: 'warning',
  acknowledged: 'neutral',
  investigating: 'progress',
  resolved: 'success',
};

export const DRIFT_KIND_LABEL: Record<DriftKind, string> = {
  added: 'Added',
  removed: 'Removed',
  changed: 'Changed',
};

export const DRIFT_CLASSIFICATION_LABEL: Record<DriftClassification, string> = {
  out_of_band: 'Changed outside Soldeck',
  soldeck_change_possible: 'Possibly done by Soldeck',
};

/** Shown instead of the classification when a finished Soldeck change explains the item. */
export const DONE_BY_SOLDECK_LABEL = 'Done by Soldeck';

/** Plain names for the configuration fields a sync compares. Unknown keys fall back to words. */
export const DRIFT_FIELD_LABELS: Record<string, string> = {
  image: 'Container image',
  images: 'Container images',
  ingress: 'Who can reach it',
  serviceAccount: 'Runs as',
  concurrency: 'Requests per instance',
  timeout: 'Request timeout',
  cpu: 'CPU',
  memory: 'Memory',
  minInstances: 'Minimum instances',
  maxInstances: 'Maximum instances',
  invokerIamDisabled: 'Public without sign-in',
  cloudSqlConnections: 'Connected databases',
  taskCount: 'Tasks per run',
  parallelism: 'Tasks at once',
  maxRetries: 'Retries per task',
  databaseVersion: 'Database version',
  tier: 'Machine size',
  availabilityType: 'High availability',
  diskSizeGb: 'Disk size (GB)',
  diskAutoresize: 'Disk grows automatically',
  backupEnabled: 'Automatic backups',
  pointInTimeRecovery: 'Point-in-time recovery',
  deletionProtection: 'Deletion protection',
  masterInstanceName: 'Primary database',
  replication: 'Replication',
  replicaLocations: 'Replica locations',
  storageClass: 'Storage class',
  versioningEnabled: 'Keeps older file versions',
  uniformBucketLevelAccess: 'Bucket-wide permissions only',
  publicAccessPrevention: 'Public access prevention',
};

/** Plain words for well-known GCP values that appear in compared fields. */
const DRIFT_VALUE_LABELS: Record<string, string> = {
  INGRESS_TRAFFIC_ALL: 'Anyone on the internet',
  INGRESS_TRAFFIC_INTERNAL_ONLY: 'Internal traffic only',
  INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER: 'Internal and load balancer traffic',
  REGIONAL: 'On (regional)',
  ZONAL: 'Off (single zone)',
  enforced: 'On',
  inherited: 'Follows the project setting',
  STANDARD: 'Standard',
  NEARLINE: 'Nearline',
  COLDLINE: 'Coldline',
  ARCHIVE: 'Archive',
};

export function driftFieldLabel(field: string): string {
  if (DRIFT_FIELD_LABELS[field]) return DRIFT_FIELD_LABELS[field];
  const words = field.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim().toLowerCase();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : field;
}

const CORRELATION_KIND_LABEL: Record<DriftCorrelation['kind'], string> = {
  ownership: 'Ownership change',
  structural: 'Resource change',
  deployment: 'Deployment',
  teardown: 'Environment teardown',
  operation: 'Operation',
};

const CORRELATION_STATUS_LABEL: Record<string, string> = {
  succeeded: 'finished',
  completed: 'finished',
  destroyed: 'finished',
  adopted: 'finished',
  released: 'finished',
  failed: 'failed',
  applying: 'in progress',
  running: 'in progress',
  recovery_required: 'needs recovery',
  rolled_back: 'rolled back',
};

/** "Resource change (finished)" instead of "structural (succeeded)". */
export function correlationLabel(correlation: Pick<DriftCorrelation, 'kind' | 'status'>): string {
  const kind = CORRELATION_KIND_LABEL[correlation.kind] ?? 'Soldeck change';
  const status = CORRELATION_STATUS_LABEL[correlation.status] ?? correlation.status.replace(/_/g, ' ');
  return `${kind} (${status})`;
}

export const SCHEDULE_INTERVAL_OPTIONS: readonly { minutes: number; label: string }[] = [
  { minutes: 15, label: 'Every 15 minutes' },
  { minutes: 60, label: 'Hourly (60 min)' },
  { minutes: 360, label: 'Every 6 hours' },
  { minutes: 720, label: 'Every 12 hours' },
  { minutes: 1440, label: 'Daily (24 hours)' },
  { minutes: 10080, label: 'Weekly (7 days)' },
];

export function formatScheduleInterval(minutes: number): string {
  const match = SCHEDULE_INTERVAL_OPTIONS.find(opt => opt.minutes === minutes);
  if (match) return match.label;
  if (minutes < 60) return `Every ${minutes} minutes`;
  if (minutes % 1440 === 0) return `Every ${minutes / 1440} days`;
  if (minutes % 60 === 0) return `Every ${minutes / 60} hours`;
  return `Every ${minutes} minutes`;
}

export function allowedDriftTransitions(status: DriftReviewStatus): readonly ('acknowledge' | 'investigate' | 'resolve')[] {
  if (status === 'open') return ['acknowledge', 'investigate', 'resolve'];
  if (status === 'acknowledged') return ['investigate', 'resolve'];
  if (status === 'investigating') return ['resolve'];
  return [];
}

export interface ConfigFieldDiff {
  field: string;
  /** Plain name for `field`. */
  label: string;
  before: string;
  after: string;
}

function formatJsonValue(value: JsonValue | undefined): string {
  if (value === undefined) return 'Not set';
  if (value === null) return 'Not set';
  if (typeof value === 'string') return DRIFT_VALUE_LABELS[value] ?? value;
  if (typeof value === 'boolean') return value ? 'On' : 'Off';
  if (typeof value === 'number') return String(value);
  if (Array.isArray(value)) return value.length ? value.map(item => formatJsonValue(item)).join(', ') : 'None';
  return JSON.stringify(value);
}

export function diffConfigurationFields(
  before: DriftResourceSnapshot | null,
  after: DriftResourceSnapshot | null,
): ConfigFieldDiff[] {
  const beforeConfig = before?.configuration ?? {};
  const afterConfig = after?.configuration ?? {};
  const keys = Array.from(new Set([...Object.keys(beforeConfig), ...Object.keys(afterConfig)])).sort();
  const diffs: ConfigFieldDiff[] = [];
  for (const field of keys) {
    const prev = beforeConfig[field];
    const next = afterConfig[field];
    if (JSON.stringify(prev) !== JSON.stringify(next)) {
      diffs.push({
        field,
        label: driftFieldLabel(field),
        before: formatJsonValue(prev),
        after: formatJsonValue(next),
      });
    }
  }
  return diffs;
}

export function isSafeInternalHref(href: string | null | undefined): href is string {
  return typeof href === 'string' && href.startsWith('/') && !href.startsWith('//');
}
