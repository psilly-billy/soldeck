import type { DatabaseTarget } from '../../../packages/core/src/database-admin';
import {
  DATABASE_METRICS_WINDOW_CONFIG,
  DatabaseMetricsError,
  summarizeMetricPoints,
  type DatabaseMetricErrorCode,
  type DatabaseMetricKey,
  type DatabaseMetricPoint,
  type DatabaseMetricSeries,
  type DatabaseMetricsPort,
  type DatabaseMetricsResponse,
  type DatabaseMetricsWindow,
} from '../../../packages/core/src/database-metrics';
import { GcpApiError, GcpCredentialsError, GcpUserTokenProvider } from './gcp-ops-adapter';

interface MetricDefinition {
  key: DatabaseMetricKey;
  suffix: string;
  unit: DatabaseMetricSeries['unit'];
  reducer: 'REDUCE_MEAN' | 'REDUCE_SUM' | 'REDUCE_MAX';
}

const METRIC_DEFINITIONS: readonly MetricDefinition[] = [
  { key: 'cpu', suffix: 'database/cpu/utilization', unit: 'ratio', reducer: 'REDUCE_MEAN' },
  { key: 'memory', suffix: 'database/memory/utilization', unit: 'ratio', reducer: 'REDUCE_MEAN' },
  { key: 'disk', suffix: 'database/disk/utilization', unit: 'ratio', reducer: 'REDUCE_MEAN' },
  { key: 'connections', suffix: 'database/postgresql/num_backends', unit: 'count', reducer: 'REDUCE_SUM' },
  { key: 'replicationLag', suffix: 'database/replication/replica_lag', unit: 'seconds', reducer: 'REDUCE_MAX' },
];

const MAX_CONCURRENCY = 3;
const MAX_PAGES_PER_METRIC = 2;
const PAGE_SIZE = 1000;
const PER_REQUEST_TIMEOUT_MS = 10_000;
const SHARED_DEADLINE_MS = 30_000;

interface MonitoringTypedValue {
  doubleValue?: unknown;
  int64Value?: unknown;
}

interface MonitoringPoint {
  interval?: { startTime?: unknown; endTime?: unknown };
  value?: MonitoringTypedValue;
}

interface MonitoringTimeSeries {
  points?: MonitoringPoint[];
}

interface MonitoringListResponse {
  timeSeries?: MonitoringTimeSeries[];
  nextPageToken?: unknown;
}

export function escapeMonitoringFilterValue(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
}

export function buildCloudSqlMetricFilter(
  projectId: string,
  instanceName: string,
  metricSuffix: string,
): string {
  const escapedProject = escapeMonitoringFilterValue(projectId);
  const escapedDatabaseId = escapeMonitoringFilterValue(`${projectId}:${instanceName}`);
  const escapedMetric = escapeMonitoringFilterValue(`cloudsql.googleapis.com/${metricSuffix}`);
  return (
    `resource.type = "cloudsql_database"` +
    ` AND resource.labels.project_id = "${escapedProject}"` +
    ` AND resource.labels.database_id = "${escapedDatabaseId}"` +
    ` AND metric.type = "${escapedMetric}"`
  );
}

function parseMonitoringNumericValue(value: MonitoringTypedValue | undefined): number {
  if (!value || typeof value !== 'object') {
    throw new DatabaseMetricsError('INVALID_RESPONSE', 502);
  }
  if (value.doubleValue !== undefined) {
    if (typeof value.doubleValue !== 'number' || !Number.isFinite(value.doubleValue)) {
      throw new DatabaseMetricsError('INVALID_RESPONSE', 502);
    }
    return value.doubleValue;
  }
  if (value.int64Value !== undefined) {
    if (typeof value.int64Value === 'number') {
      if (!Number.isFinite(value.int64Value)) {
        throw new DatabaseMetricsError('INVALID_RESPONSE', 502);
      }
      return value.int64Value;
    }
    if (typeof value.int64Value === 'string' && /^-?\d+$/.test(value.int64Value.trim())) {
      const parsed = Number(value.int64Value.trim());
      if (Number.isFinite(parsed)) return parsed;
    }
    throw new DatabaseMetricsError('INVALID_RESPONSE', 502);
  }
  throw new DatabaseMetricsError('INVALID_RESPONSE', 502);
}

function parseMonitoringPoints(response: unknown): {
  points: DatabaseMetricPoint[];
  nextPageToken: string | null;
} {
  if (!response || typeof response !== 'object' || Array.isArray(response)) {
    throw new DatabaseMetricsError('INVALID_RESPONSE', 502);
  }
  const body = response as MonitoringListResponse;
  if (body.timeSeries !== undefined && !Array.isArray(body.timeSeries)) {
    throw new DatabaseMetricsError('INVALID_RESPONSE', 502);
  }
  const points: DatabaseMetricPoint[] = [];
  for (const series of body.timeSeries ?? []) {
    if (!series || typeof series !== 'object') {
      throw new DatabaseMetricsError('INVALID_RESPONSE', 502);
    }
    if (series.points !== undefined && !Array.isArray(series.points)) {
      throw new DatabaseMetricsError('INVALID_RESPONSE', 502);
    }
    for (const point of series.points ?? []) {
      const rawTimestamp = point?.interval?.endTime ?? point?.interval?.startTime;
      if (typeof rawTimestamp !== 'string' || Number.isNaN(Date.parse(rawTimestamp))) {
        throw new DatabaseMetricsError('INVALID_RESPONSE', 502);
      }
      const numeric = parseMonitoringNumericValue(point.value);
      points.push({ timestamp: rawTimestamp, value: numeric });
    }
  }
  const nextPageToken =
    typeof body.nextPageToken === 'string' && body.nextPageToken.trim().length > 0
      ? body.nextPageToken.trim()
      : null;
  return { points, nextPageToken };
}

function classifyProviderError(error: unknown): DatabaseMetricErrorCode {
  if (error instanceof DatabaseMetricsError) {
    return error.code;
  }
  if (error instanceof GcpCredentialsError) {
    return error.status === 401 || error.status === 403 ? 'PERMISSION_DENIED' : 'UNAVAILABLE';
  }
  if (error instanceof GcpApiError) {
    if (error.status === 401 || error.status === 403) return 'PERMISSION_DENIED';
    return 'UNAVAILABLE';
  }
  if (error && typeof error === 'object' && 'status' in error) {
    const status = (error as { status?: unknown }).status;
    if (status === 401 || status === 403) return 'PERMISSION_DENIED';
  }
  return 'UNAVAILABLE';
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function runWorker() {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index]);
    }
  }

  const runners = Array.from({ length: Math.min(limit, items.length) }, () => runWorker());
  await Promise.all(runners);
  return results;
}

export interface GcpDatabaseMetricsAdapterOptions {
  tokenProvider?: Pick<GcpUserTokenProvider, 'requestJson'>;
  now?: () => Date;
  perRequestTimeoutMs?: number;
  sharedDeadlineMs?: number;
}

export class GcpDatabaseMetricsAdapter implements DatabaseMetricsPort {
  private readonly tokenProvider: Pick<GcpUserTokenProvider, 'requestJson'>;
  private readonly now: () => Date;
  private readonly perRequestTimeoutMs: number;
  private readonly sharedDeadlineMs: number;

  constructor(options: GcpDatabaseMetricsAdapterOptions = {}) {
    this.tokenProvider = options.tokenProvider ?? new GcpUserTokenProvider();
    this.now = options.now ?? (() => new Date());
    this.perRequestTimeoutMs = options.perRequestTimeoutMs ?? PER_REQUEST_TIMEOUT_MS;
    this.sharedDeadlineMs = options.sharedDeadlineMs ?? SHARED_DEADLINE_MS;
  }

  async read(
    target: DatabaseTarget,
    window: DatabaseMetricsWindow,
    callerSignal?: AbortSignal,
  ): Promise<DatabaseMetricsResponse> {
    const config = DATABASE_METRICS_WINDOW_CONFIG[window];
    const endDate = this.now();
    const startDate = new Date(endDate.getTime() - config.durationSeconds * 1000);
    const startTime = startDate.toISOString();
    const endTime = endDate.toISOString();

    const deadlineSignal = AbortSignal.timeout(this.sharedDeadlineMs);
    const sharedSignal = callerSignal
      ? AbortSignal.any([callerSignal, deadlineSignal])
      : deadlineSignal;

    const series = await runWithConcurrency(METRIC_DEFINITIONS, MAX_CONCURRENCY, async definition => {
      if (sharedSignal.aborted) {
        return {
          key: definition.key,
          unit: definition.unit,
          status: 'error' as const,
          points: [],
          current: null,
          currentAt: null,
          min: null,
          avg: null,
          max: null,
          errorCode: 'UNAVAILABLE' as const,
        };
      }
      try {
        const rawPoints: DatabaseMetricPoint[] = [];
        let pageToken: string | null = null;

        for (let page = 0; page < MAX_PAGES_PER_METRIC; page += 1) {
          const params = new URLSearchParams({
            filter: buildCloudSqlMetricFilter(target.projectId, target.name, definition.suffix),
            'interval.startTime': startTime,
            'interval.endTime': endTime,
            'aggregation.alignmentPeriod': `${config.alignmentPeriodSeconds}s`,
            'aggregation.perSeriesAligner': 'ALIGN_MEAN',
            'aggregation.crossSeriesReducer': definition.reducer,
            pageSize: String(PAGE_SIZE),
          });
          if (pageToken) {
            params.set('pageToken', pageToken);
          }

          const url = `https://monitoring.googleapis.com/v3/projects/${encodeURIComponent(target.projectId)}/timeSeries?${params.toString()}`;
          const perCallSignal = AbortSignal.any([sharedSignal, AbortSignal.timeout(this.perRequestTimeoutMs)]);
          const payload = await this.tokenProvider.requestJson<unknown>(target.projectId, url, {
            method: 'GET',
            signal: perCallSignal,
          });
          const parsed = parseMonitoringPoints(payload);
          rawPoints.push(...parsed.points);
          pageToken = parsed.nextPageToken;
          if (!pageToken) break;
        }

        if (pageToken) {
          return {
            key: definition.key,
            unit: definition.unit,
            status: 'error' as const,
            points: [],
            current: null,
            currentAt: null,
            min: null,
            avg: null,
            max: null,
            errorCode: 'RESULT_LIMIT' as const,
          };
        }

        if (definition.key === 'replicationLag') {
          const sortedAll = [...rawPoints].sort(
            (a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp),
          );
          if (sortedAll.length === 0) {
            return {
              key: definition.key,
              unit: definition.unit,
              status: 'not_applicable' as const,
              points: [],
              current: null,
              currentAt: null,
              min: null,
              avg: null,
              max: null,
            };
          }
          const latestWasNegative = sortedAll[sortedAll.length - 1].value < 0;
          const validLagPoints = sortedAll.filter(point => point.value >= 0);
          if (validLagPoints.length === 0) {
            return {
              key: definition.key,
              unit: definition.unit,
              status: 'not_applicable' as const,
              points: [],
              current: null,
              currentAt: null,
              min: null,
              avg: null,
              max: null,
              replicationInactive: true,
            };
          }
          const summary = summarizeMetricPoints(validLagPoints);
          return {
            key: definition.key,
            unit: definition.unit,
            status: 'ok' as const,
            ...summary,
            ...(latestWasNegative ? { replicationInactive: true } : {}),
          };
        }

        const summary = summarizeMetricPoints(rawPoints);
        if (summary.points.length === 0) {
          return {
            key: definition.key,
            unit: definition.unit,
            status: 'empty' as const,
            ...summary,
          };
        }
        return {
          key: definition.key,
          unit: definition.unit,
          status: 'ok' as const,
          ...summary,
        };
      } catch (error) {
        const errorCode = classifyProviderError(error);
        return {
          key: definition.key,
          unit: definition.unit,
          status: 'error' as const,
          points: [],
          current: null,
          currentAt: null,
          min: null,
          avg: null,
          max: null,
          errorCode,
        };
      }
    });

    // If every queried metric failed with PERMISSION_DENIED, return a sanitized 403.
    if (series.length > 0 && series.every(item => item.status === 'error' && item.errorCode === 'PERMISSION_DENIED')) {
      throw new DatabaseMetricsError('PERMISSION_DENIED', 403);
    }

    return {
      databaseId: target.id,
      window,
      startTime,
      endTime,
      alignmentPeriodSeconds: config.alignmentPeriodSeconds,
      fetchedAt: this.now().toISOString(),
      series,
    };
  }
}

export type FakeMetricsScenario =
  | 'ok'
  | 'empty'
  | 'permission_denied'
  | 'partial_error'
  | 'replication_inactive';

export interface FakeDatabaseMetricsAdapterOptions {
  now?: () => Date;
  scenario?: FakeMetricsScenario;
  scenariosByDatabaseId?: Record<string, FakeMetricsScenario>;
}

export class FakeDatabaseMetricsAdapter implements DatabaseMetricsPort {
  readonly calls: Array<{ target: DatabaseTarget; window: DatabaseMetricsWindow }> = [];
  private readonly now: () => Date;
  private scenario: FakeMetricsScenario;
  private readonly scenariosByDatabaseId: Map<string, FakeMetricsScenario>;

  constructor(options: FakeDatabaseMetricsAdapterOptions = {}) {
    this.now = options.now ?? (() => new Date('2026-11-27T12:00:00.000Z'));
    this.scenario = options.scenario ?? 'ok';
    this.scenariosByDatabaseId = new Map(Object.entries(options.scenariosByDatabaseId ?? {}));
  }

  setScenario(scenario: FakeMetricsScenario, databaseId?: string): void {
    if (databaseId) {
      this.scenariosByDatabaseId.set(databaseId, scenario);
    } else {
      this.scenario = scenario;
    }
  }

  async read(
    target: DatabaseTarget,
    window: DatabaseMetricsWindow,
  ): Promise<DatabaseMetricsResponse> {
    this.calls.push({ target, window });
    const scenario = this.scenariosByDatabaseId.get(target.id) ?? this.scenario;

    if (scenario === 'permission_denied') {
      throw new DatabaseMetricsError('PERMISSION_DENIED', 403);
    }

    const config = DATABASE_METRICS_WINDOW_CONFIG[window];
    const endDate = this.now();
    const startDate = new Date(endDate.getTime() - config.durationSeconds * 1000);
    const startTime = startDate.toISOString();
    const endTime = endDate.toISOString();

    if (scenario === 'empty') {
      return {
        databaseId: target.id,
        window,
        startTime,
        endTime,
        alignmentPeriodSeconds: config.alignmentPeriodSeconds,
        fetchedAt: endTime,
        series: METRIC_DEFINITIONS.map(def => ({
          key: def.key,
          unit: def.unit,
          status: def.key === 'replicationLag' ? 'not_applicable' : 'empty',
          points: [],
          current: null,
          currentAt: null,
          min: null,
          avg: null,
          max: null,
        })),
      };
    }

    const sampleCount = 12;
    const stepMs = Math.floor((config.durationSeconds * 1000) / sampleCount);
    const makePoints = (values: readonly number[]): DatabaseMetricPoint[] =>
      values.map((value, idx) => ({
        timestamp: new Date(startDate.getTime() + (idx + 1) * stepMs).toISOString(),
        value,
      }));

    const cpuSummary = summarizeMetricPoints(
      makePoints([0.18, 0.22, 0.24, 0.21, 0.29, 0.34, 0.31, 0.27, 0.25, 0.28, 0.26, 0.24]),
    );
    const memorySummary = summarizeMetricPoints(
      makePoints([0.48, 0.49, 0.50, 0.51, 0.52, 0.53, 0.52, 0.51, 0.52, 0.53, 0.54, 0.53]),
    );
    const diskSummary = summarizeMetricPoints(
      makePoints([0.31, 0.31, 0.31, 0.32, 0.32, 0.32, 0.32, 0.32, 0.33, 0.33, 0.33, 0.33]),
    );
    const connectionsSummary = summarizeMetricPoints(
      makePoints([8, 10, 12, 11, 15, 19, 17, 14, 13, 16, 15, 14]),
    );

    const series: DatabaseMetricSeries[] = [
      { key: 'cpu', unit: 'ratio', status: 'ok', ...cpuSummary },
      { key: 'memory', unit: 'ratio', status: 'ok', ...memorySummary },
      scenario === 'partial_error'
        ? {
            key: 'disk',
            unit: 'ratio',
            status: 'error',
            points: [],
            current: null,
            currentAt: null,
            min: null,
            avg: null,
            max: null,
            errorCode: 'UNAVAILABLE',
          }
        : { key: 'disk', unit: 'ratio', status: 'ok', ...diskSummary },
      { key: 'connections', unit: 'count', status: 'ok', ...connectionsSummary },
      scenario === 'replication_inactive'
        ? {
            key: 'replicationLag',
            unit: 'seconds',
            status: 'not_applicable',
            points: [],
            current: null,
            currentAt: null,
            min: null,
            avg: null,
            max: null,
            replicationInactive: true,
          }
        : {
            key: 'replicationLag',
            unit: 'seconds',
            status: 'not_applicable',
            points: [],
            current: null,
            currentAt: null,
            min: null,
            avg: null,
            max: null,
          },
    ];

    return {
      databaseId: target.id,
      window,
      startTime,
      endTime,
      alignmentPeriodSeconds: config.alignmentPeriodSeconds,
      fetchedAt: endTime,
      series,
    };
  }
}
