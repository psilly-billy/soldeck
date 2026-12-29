/**
 * Pure helpers for the database Metrics panel: what each Cloud Monitoring card shows, how a value
 * reads, when it counts as high, and the geometry of its SVG sparkline.
 */
import { databaseEngineLabel, type DatabaseEngine } from '../../../../../packages/core/src/database-engines';
import type {
  DatabaseMetricKey,
  DatabaseMetricPoint,
  DatabaseMetricSeries,
} from '../../../../../packages/core/src/database-metrics';

export interface MetricCardMetadata {
  key: DatabaseMetricKey;
  label: string;
  description: string;
}

export const DATABASE_METRIC_CARD_META: Record<DatabaseMetricKey, MetricCardMetadata> = {
  cpu: {
    key: 'cpu',
    label: 'CPU utilization',
    description: 'Average CPU use over the selected time range.',
  },
  memory: {
    key: 'memory',
    label: 'Memory utilization',
    description: 'Average memory use over the selected time range.',
  },
  disk: {
    key: 'disk',
    label: 'Disk utilization',
    description: 'Average disk use over the selected time range.',
  },
  connections: {
    key: 'connections',
    label: 'Connections',
    description: 'Open database connections, including idle ones.',
  },
  replicationLag: {
    key: 'replicationLag',
    label: 'Replication lag',
    description: 'Longest delay, in seconds, before a replica caught up, over the selected time range.',
  },
};

export function metricCardMeta(key: DatabaseMetricKey, engine?: DatabaseEngine): MetricCardMetadata {
  const base = DATABASE_METRIC_CARD_META[key];
  if (key === 'connections' && engine) {
    return { ...base, description: `Open ${databaseEngineLabel(engine)} connections, including idle ones.` };
  }
  return base;
}

export function formatMetricValue(
  value: number | null,
  unit: DatabaseMetricSeries['unit'],
): string {
  if (value === null || !Number.isFinite(value)) return '—';
  if (unit === 'ratio') {
    const pct = value * 100;
    return `${pct >= 100 ? pct.toFixed(0) : pct.toFixed(1)}%`;
  }
  if (unit === 'count') {
    return Number.isInteger(value) ? String(value) : value.toFixed(1);
  }
  return value < 10 ? `${value.toFixed(2)}s` : `${value.toFixed(1)}s`;
}

/**
 * Usage levels for the CPU, memory and disk tiles (L14), as fractions of the instance's capacity.
 * Disk warns earlier: a full disk stops writes, and growing it takes time.
 */
export const DATABASE_METRIC_THRESHOLDS = {
  cpu: { warning: 0.8, critical: 0.95 },
  memory: { warning: 0.85, critical: 0.95 },
  disk: { warning: 0.75, critical: 0.9 },
} as const satisfies Partial<Record<DatabaseMetricKey, { warning: number; critical: number }>>;

export type DatabaseMetricLevel = 'normal' | 'warning' | 'critical';

export interface DatabaseMetricLevelView {
  level: DatabaseMetricLevel;
  /** Tone for the value, the line and the pill. `null` when usage is normal. */
  tone: 'warning' | 'danger' | null;
  /** Short text cue, so colour is never the only signal. */
  label: string | null;
  /** One sentence on why, for the pill tooltip and screen readers. */
  hint: string | null;
}

const NORMAL_LEVEL: DatabaseMetricLevelView = { level: 'normal', tone: null, label: null, hint: null };

/** How high the latest CPU, memory or disk reading is. Other metrics, and missing data, are always normal. */
export function databaseMetricLevel(
  series: Pick<DatabaseMetricSeries, 'key' | 'status' | 'current' | 'unit'>,
): DatabaseMetricLevelView {
  if (series.status !== 'ok' || series.unit !== 'ratio') return NORMAL_LEVEL;
  if (series.key !== 'cpu' && series.key !== 'memory' && series.key !== 'disk') return NORMAL_LEVEL;
  const value = series.current;
  if (value === null || !Number.isFinite(value)) return NORMAL_LEVEL;
  const limits = DATABASE_METRIC_THRESHOLDS[series.key];
  const used = `${formatMetricValue(value, 'ratio')} in use.`;
  if (value >= limits.critical) {
    const advice = series.key === 'disk' ? 'Add storage before the disk fills up.' : 'Consider a larger instance size.';
    return { level: 'critical', tone: 'danger', label: 'Very high', hint: `${used} ${advice}` };
  }
  if (value >= limits.warning) {
    return { level: 'warning', tone: 'warning', label: 'High', hint: `${used} Keep an eye on it.` };
  }
  return NORMAL_LEVEL;
}

export interface SparklinePointCoord {
  x: number;
  y: number;
  timestamp: string;
  value: number;
}

export type SparklineGeometry =
  | { kind: 'empty'; width: number; height: number; segments: SparklinePointCoord[][] }
  | { kind: 'single'; width: number; height: number; point: SparklinePointCoord; segments: SparklinePointCoord[][] }
  | {
      kind: 'flat';
      width: number;
      height: number;
      y: number;
      points: SparklinePointCoord[];
      segments: SparklinePointCoord[][];
      polyline: string;
    }
  | {
      kind: 'line';
      width: number;
      height: number;
      points: SparklinePointCoord[];
      segments: SparklinePointCoord[][];
      polyline: string;
    };

function splitSparklineSegments(
  coords: readonly SparklinePointCoord[],
  alignmentPeriodSeconds?: number,
): SparklinePointCoord[][] {
  if (coords.length === 0) return [];
  if (!alignmentPeriodSeconds || alignmentPeriodSeconds <= 0) {
    return [[...coords]];
  }
  const gapThresholdMs = alignmentPeriodSeconds * 1.5 * 1000;
  const segments: SparklinePointCoord[][] = [[coords[0]]];
  for (let i = 1; i < coords.length; i += 1) {
    const prevTs = Date.parse(coords[i - 1].timestamp);
    const currTs = Date.parse(coords[i].timestamp);
    if (currTs - prevTs > gapThresholdMs) {
      segments.push([coords[i]]);
    } else {
      segments[segments.length - 1].push(coords[i]);
    }
  }
  return segments;
}

/**
 * Projects metric points onto an inline SVG viewport without fabricating values
 * for missing intervals and without NaN coordinates on single-point or flat series.
 * When `alignmentPeriodSeconds` is provided, splits points into separate segments
 * across missing sampling buckets so gaps remain visible.
 */
export function buildSparklineGeometry(
  rawPoints: readonly DatabaseMetricPoint[],
  width = 220,
  height = 56,
  timeBounds?: { startTime?: string; endTime?: string; alignmentPeriodSeconds?: number },
): SparklineGeometry {
  const padX = 4;
  const padY = 6;
  const usableW = Math.max(width - padX * 2, 1);
  const usableH = Math.max(height - padY * 2, 1);

  const valid = [...rawPoints]
    .filter(p => Number.isFinite(p.value) && !Number.isNaN(Date.parse(p.timestamp)))
    .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));

  if (valid.length === 0) {
    return { kind: 'empty', width, height, segments: [] };
  }

  const parsedStart = timeBounds?.startTime ? Date.parse(timeBounds.startTime) : Number.NaN;
  const parsedEnd = timeBounds?.endTime ? Date.parse(timeBounds.endTime) : Number.NaN;
  const firstTs = Date.parse(valid[0].timestamp);
  const lastTs = Date.parse(valid[valid.length - 1].timestamp);
  const minTs = Number.isFinite(parsedStart) ? Math.min(parsedStart, firstTs) : firstTs;
  const maxTs = Number.isFinite(parsedEnd) ? Math.max(parsedEnd, lastTs) : lastTs;
  const spanTs = maxTs - minTs;

  const projectX = (ts: number, idx: number, total: number): number => {
    if (spanTs > 0) {
      return Number((padX + ((ts - minTs) / spanTs) * usableW).toFixed(2));
    }
    if (total === 1) {
      return Number((width / 2).toFixed(2));
    }
    return Number((padX + (idx / (total - 1)) * usableW).toFixed(2));
  };

  if (valid.length === 1) {
    const p = valid[0];
    const point: SparklinePointCoord = {
      x: projectX(Date.parse(p.timestamp), 0, 1),
      y: Number((height / 2).toFixed(2)),
      timestamp: p.timestamp,
      value: p.value,
    };
    return {
      kind: 'single',
      width,
      height,
      point,
      segments: [[point]],
    };
  }

  let minVal = valid[0].value;
  let maxVal = valid[0].value;
  for (const p of valid) {
    if (p.value < minVal) minVal = p.value;
    if (p.value > maxVal) maxVal = p.value;
  }

  if (maxVal === minVal) {
    const midY = Number((height / 2).toFixed(2));
    const coords = valid.map((p, idx) => ({
      x: projectX(Date.parse(p.timestamp), idx, valid.length),
      y: midY,
      timestamp: p.timestamp,
      value: p.value,
    }));
    return {
      kind: 'flat',
      width,
      height,
      y: midY,
      points: coords,
      segments: splitSparklineSegments(coords, timeBounds?.alignmentPeriodSeconds),
      polyline: coords.map(c => `${c.x},${c.y}`).join(' '),
    };
  }

  const valSpan = maxVal - minVal;
  const coords = valid.map((p, idx) => ({
    x: projectX(Date.parse(p.timestamp), idx, valid.length),
    y: Number((padY + (1 - (p.value - minVal) / valSpan) * usableH).toFixed(2)),
    timestamp: p.timestamp,
    value: p.value,
  }));

  return {
    kind: 'line',
    width,
    height,
    points: coords,
    segments: splitSparklineSegments(coords, timeBounds?.alignmentPeriodSeconds),
    polyline: coords.map(c => `${c.x},${c.y}`).join(' '),
  };
}
