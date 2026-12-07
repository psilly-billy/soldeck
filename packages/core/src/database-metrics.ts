import type { DatabaseTarget } from './database-admin';

export const DATABASE_METRICS_WINDOWS = ['1h', '6h', '24h', '7d'] as const;
export type DatabaseMetricsWindow = (typeof DATABASE_METRICS_WINDOWS)[number];

export const DATABASE_METRIC_KEYS = [
  'cpu',
  'memory',
  'disk',
  'connections',
  'replicationLag',
] as const;
export type DatabaseMetricKey = (typeof DATABASE_METRIC_KEYS)[number];

export type DatabaseMetricErrorCode =
  | 'PERMISSION_DENIED'
  | 'UNAVAILABLE'
  | 'INVALID_RESPONSE'
  | 'RESULT_LIMIT';

export interface DatabaseMetricPoint {
  timestamp: string;
  value: number;
}

export interface DatabaseMetricSeries {
  key: DatabaseMetricKey;
  unit: 'ratio' | 'count' | 'seconds';
  status: 'ok' | 'empty' | 'not_applicable' | 'error';
  points: DatabaseMetricPoint[];
  current: number | null;
  currentAt: string | null;
  min: number | null;
  avg: number | null;
  max: number | null;
  errorCode?: DatabaseMetricErrorCode;
  replicationInactive?: boolean;
}

export interface DatabaseMetricsResponse {
  databaseId: string;
  window: DatabaseMetricsWindow;
  startTime: string;
  endTime: string;
  alignmentPeriodSeconds: number;
  fetchedAt: string;
  series: DatabaseMetricSeries[];
}

export interface DatabaseMetricsPort {
  read(
    target: DatabaseTarget,
    window: DatabaseMetricsWindow,
    signal?: AbortSignal,
  ): Promise<DatabaseMetricsResponse>;
}

export class InvalidDatabaseMetricsWindowError extends Error {
  readonly status = 400;

  constructor(message = 'Choose a valid metrics window: 1h, 6h, 24h, or 7d.') {
    super(message);
    this.name = 'InvalidDatabaseMetricsWindowError';
  }
}

export const DATABASE_METRIC_ERROR_MESSAGES: Record<DatabaseMetricErrorCode, string> = {
  PERMISSION_DENIED: 'Cloud Monitoring permission is required to read Cloud SQL metrics (roles/monitoring.viewer).',
  UNAVAILABLE: 'Cloud Monitoring metrics are temporarily unavailable. Try again shortly.',
  INVALID_RESPONSE: 'Cloud Monitoring returned an unexpected metrics response.',
  RESULT_LIMIT: 'Cloud Monitoring returned too many samples for the requested window.',
};

export class DatabaseMetricsError extends Error {
  constructor(
    readonly code: DatabaseMetricErrorCode,
    readonly status: 403 | 502 | 503 | 504,
    message = DATABASE_METRIC_ERROR_MESSAGES[code],
  ) {
    super(message);
    this.name = 'DatabaseMetricsError';
  }
}

export const DATABASE_METRICS_WINDOW_CONFIG: Record<
  DatabaseMetricsWindow,
  { durationSeconds: number; alignmentPeriodSeconds: number }
> = {
  '1h': { durationSeconds: 3600, alignmentPeriodSeconds: 60 },
  '6h': { durationSeconds: 6 * 3600, alignmentPeriodSeconds: 300 },
  '24h': { durationSeconds: 24 * 3600, alignmentPeriodSeconds: 900 },
  '7d': { durationSeconds: 7 * 24 * 3600, alignmentPeriodSeconds: 3600 },
};

export function parseDatabaseMetricsWindow(value: unknown): DatabaseMetricsWindow {
  if (value === undefined || value === null) return '1h';
  if (typeof value !== 'string') {
    throw new InvalidDatabaseMetricsWindowError();
  }
  const normalized = value.trim();
  if ((DATABASE_METRICS_WINDOWS as readonly string[]).includes(normalized)) {
    return normalized as DatabaseMetricsWindow;
  }
  throw new InvalidDatabaseMetricsWindowError();
}

export interface MetricSummaryStats {
  points: DatabaseMetricPoint[];
  current: number | null;
  currentAt: string | null;
  min: number | null;
  avg: number | null;
  max: number | null;
}

export function summarizeMetricPoints(rawPoints: readonly DatabaseMetricPoint[]): MetricSummaryStats {
  const sorted = [...rawPoints]
    .filter(p => Number.isFinite(p.value) && !Number.isNaN(Date.parse(p.timestamp)))
    .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));

  if (sorted.length === 0) {
    return { points: [], current: null, currentAt: null, min: null, avg: null, max: null };
  }

  let min = sorted[0].value;
  let max = sorted[0].value;
  let sum = 0;
  for (const point of sorted) {
    if (point.value < min) min = point.value;
    if (point.value > max) max = point.value;
    sum += point.value;
  }
  const last = sorted[sorted.length - 1];
  return {
    points: sorted,
    current: last.value,
    currentAt: last.timestamp,
    min,
    avg: sum / sorted.length,
    max,
  };
}
