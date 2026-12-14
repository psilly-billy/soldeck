// The database metrics adapter for the fake cloud mode (`SOLDECK_USE_FAKE_CLOUD=true`) and the tests. It never calls Google.
// Only the places that choose between the fake and the real adapter import it (eslint.config.mjs).
import type { DatabaseTarget } from '../../../core/src/database-admin';
import {
  DATABASE_METRICS_WINDOW_CONFIG,
  DatabaseMetricsError,
  summarizeMetricPoints,
  type DatabaseMetricPoint,
  type DatabaseMetricSeries,
  type DatabaseMetricsPort,
  type DatabaseMetricsResponse,
  type DatabaseMetricsWindow,
} from '../../../core/src/database-metrics';
import { METRIC_DEFINITIONS } from '../gcp-database-metrics';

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
