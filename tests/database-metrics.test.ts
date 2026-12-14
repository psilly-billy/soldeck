import { describe, expect, test, vi } from 'vitest';
import type { DatabaseTarget } from '../packages/core/src/database-admin';
import {
  DatabaseMetricsError,
  InvalidDatabaseMetricsWindowError,
  parseDatabaseMetricsWindow,
} from '../packages/core/src/database-metrics';
import { buildCloudSqlMetricFilter, GcpDatabaseMetricsAdapter } from '../packages/gcp/src/gcp-database-metrics';
import { FakeDatabaseMetricsAdapter } from '../packages/gcp/src/fakes/gcp-database-metrics';
import { GcpApiError } from '../packages/gcp/src/gcp-api-error';
import { GcpUserTokenProvider } from '../packages/gcp/src/gcp-token-provider';

const sampleTarget: DatabaseTarget = {
  organizationId: '11111111-1111-4111-8111-111111111111',
  id: '22222222-2222-4222-8222-222222222222',
  name: 'orders-db',
  projectId: 'soldeck-demo',
  region: 'us-central1',
  cloudTargetId: '33333333-3333-4333-8333-333333333333',
  applicationId: '44444444-4444-4444-8444-444444444444',
  environmentId: '55555555-5555-4555-8555-555555555555',
  environmentName: 'prod',
  protectionTier: 'protected',
};

describe('Cloud Monitoring database metrics adapter', () => {
  test('parseDatabaseMetricsWindow defaults to 1h and rejects invalid values', () => {
    expect(parseDatabaseMetricsWindow(undefined)).toBe('1h');
    expect(parseDatabaseMetricsWindow(null)).toBe('1h');
    expect(parseDatabaseMetricsWindow('1h')).toBe('1h');
    expect(parseDatabaseMetricsWindow('6h')).toBe('6h');
    expect(parseDatabaseMetricsWindow('24h')).toBe('24h');
    expect(parseDatabaseMetricsWindow('7d')).toBe('7d');
    for (const bad of ['', '5m', '30d', '1H', 60, ['1h']]) {
      expect(() => parseDatabaseMetricsWindow(bad)).toThrow(InvalidDatabaseMetricsWindowError);
    }
  });

  test('builds escaped filters, bounds concurrency to 3, handles pagination, INT64, sorting, gaps, and negative replication lag', async () => {
    expect(buildCloudSqlMetricFilter('proj"a', 'inst\\b', 'database/cpu/utilization')).toBe(
      'resource.type = "cloudsql_database" AND resource.labels.project_id = "proj\\"a" AND resource.labels.database_id = "proj\\"a:inst\\\\b" AND metric.type = "cloudsql.googleapis.com/database/cpu/utilization"',
    );

    let inFlight = 0;
    let peakConcurrency = 0;
    const requestedUrls: string[] = [];

    const tokenProvider = {
      requestJson: vi.fn(async (_projectId: string, url: string) => {
        inFlight += 1;
        peakConcurrency = Math.max(peakConcurrency, inFlight);
        requestedUrls.push(url);
        await new Promise(resolve => setTimeout(resolve, 10));
        inFlight -= 1;

        const parsedUrl = new URL(url);
        const filter = parsedUrl.searchParams.get('filter') ?? '';
        const pageToken = parsedUrl.searchParams.get('pageToken');

        if (filter.includes('cpu/utilization')) {
          expect(parsedUrl.searchParams.get('aggregation.crossSeriesReducer')).toBe('REDUCE_MEAN');
          expect(parsedUrl.searchParams.get('aggregation.alignmentPeriod')).toBe('300s');
          expect(parsedUrl.searchParams.get('aggregation.perSeriesAligner')).toBe('ALIGN_MEAN');
          // Out-of-order timestamps with gap in the middle across 2 pages.
          if (!pageToken) {
            return {
              timeSeries: [
                {
                  points: [
                    { interval: { endTime: '2026-11-27T11:55:00.000Z' }, value: { doubleValue: 0.4 } },
                    { interval: { endTime: '2026-11-27T11:00:00.000Z' }, value: { doubleValue: 0.2 } },
                  ],
                },
              ],
              nextPageToken: 'page-2',
            };
          }
          return {
            timeSeries: [
              {
                points: [
                  { interval: { endTime: '2026-11-27T11:30:00.000Z' }, value: { doubleValue: 0.3 } },
                ],
              },
            ],
          };
        }

        if (filter.includes('memory/utilization')) {
          // 3+ pages exceeds MAX_PAGES_PER_METRIC -> must report RESULT_LIMIT, never silent truncation.
          return {
            timeSeries: [
              { points: [{ interval: { endTime: '2026-11-27T11:50:00.000Z' }, value: { doubleValue: 0.5 } }] },
            ],
            nextPageToken: pageToken ? 'page-3-overflow' : 'page-2',
          };
        }

        if (filter.includes('disk/utilization')) {
          // Empty series -> null summaries.
          return { timeSeries: [] };
        }

        if (filter.includes('num_backends')) {
          expect(parsedUrl.searchParams.get('aggregation.crossSeriesReducer')).toBe('REDUCE_SUM');
          return {
            timeSeries: [
              {
                points: [
                  { interval: { endTime: '2026-11-27T11:50:00.000Z' }, value: { int64Value: '12' } },
                  { interval: { endTime: '2026-11-27T11:55:00.000Z' }, value: { int64Value: 18 } },
                ],
              },
            ],
          };
        }

        if (filter.includes('replica_lag')) {
          expect(parsedUrl.searchParams.get('aggregation.crossSeriesReducer')).toBe('REDUCE_MAX');
          // Negative values indicate inactive replication; exclude from numeric summaries.
          return {
            timeSeries: [
              {
                points: [
                  { interval: { endTime: '2026-11-27T11:50:00.000Z' }, value: { doubleValue: -1 } },
                  { interval: { endTime: '2026-11-27T11:55:00.000Z' }, value: { doubleValue: -1 } },
                ],
              },
            ],
          };
        }

        return { timeSeries: [] };
      }),
    };

    const adapter = new GcpDatabaseMetricsAdapter({
      tokenProvider: tokenProvider as never,
      now: () => new Date('2026-11-27T12:00:00.000Z'),
    });

    const result = await adapter.read(sampleTarget, '6h');
    expect(peakConcurrency).toBeLessThanOrEqual(3);
    expect(result.window).toBe('6h');
    expect(result.alignmentPeriodSeconds).toBe(300);
    expect(result.startTime).toBe('2026-11-27T06:00:00.000Z');
    expect(result.endTime).toBe('2026-11-27T12:00:00.000Z');

    const cpu = result.series.find(s => s.key === 'cpu')!;
    expect(cpu.status).toBe('ok');
    expect(cpu.points.map(p => p.timestamp)).toEqual([
      '2026-11-27T11:00:00.000Z',
      '2026-11-27T11:30:00.000Z',
      '2026-11-27T11:55:00.000Z',
    ]);
    expect(cpu.min).toBe(0.2);
    expect(cpu.max).toBe(0.4);
    expect(cpu.avg).toBeCloseTo(0.3, 6);
    expect(cpu.current).toBe(0.4);

    const memory = result.series.find(s => s.key === 'memory')!;
    expect(memory.status).toBe('error');
    expect(memory.errorCode).toBe('RESULT_LIMIT');
    expect(memory.points).toEqual([]);
    expect(memory.current).toBeNull();

    const disk = result.series.find(s => s.key === 'disk')!;
    expect(disk.status).toBe('empty');
    expect(disk.min).toBeNull();
    expect(disk.avg).toBeNull();
    expect(disk.max).toBeNull();

    const connections = result.series.find(s => s.key === 'connections')!;
    expect(connections.status).toBe('ok');
    expect(connections.current).toBe(18);
    expect(connections.min).toBe(12);
    expect(connections.avg).toBe(15);

    const lag = result.series.find(s => s.key === 'replicationLag')!;
    expect(lag.status).toBe('not_applicable');
    expect(lag.replicationInactive).toBe(true);
    expect(lag.points).toEqual([]);
    expect(lag.current).toBeNull();
  });

  test('throws sanitized 403 when all metrics are permission-denied and propagates caller cancellation', async () => {
    const deniedProvider = {
      requestJson: vi.fn(async () => {
        throw new GcpApiError('monitoring', 403, 'Secret raw Google URL https://monitoring.googleapis.com/secret-token');
      }),
    };
    const adapter = new GcpDatabaseMetricsAdapter({ tokenProvider: deniedProvider as never });
    await expect(adapter.read(sampleTarget, '1h')).rejects.toMatchObject({
      name: 'DatabaseMetricsError',
      code: 'PERMISSION_DENIED',
      status: 403,
    });
    try {
      await adapter.read(sampleTarget, '1h');
    } catch (error) {
      expect(error).toBeInstanceOf(DatabaseMetricsError);
      expect((error as Error).message).not.toContain('secret-token');
      expect((error as Error).message).not.toContain('https://monitoring.googleapis.com');
    }

    // Caller AbortSignal is combined and passed into tokenProvider.requestJson.
    const seenSignals: Array<AbortSignal | undefined> = [];
    const abortController = new AbortController();
    abortController.abort(new DOMException('Cancelled', 'AbortError'));
    const signalProvider = {
      requestJson: vi.fn(async (_projectId: string, _url: string, init?: RequestInit) => {
        seenSignals.push(init?.signal ?? undefined);
        if (init?.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        return { timeSeries: [] };
      }),
    };
    const cancelAdapter = new GcpDatabaseMetricsAdapter({ tokenProvider: signalProvider as never });
    const cancelledResult = await cancelAdapter.read(sampleTarget, '1h', abortController.signal);
    expect(seenSignals.every(s => s?.aborted === true)).toBe(true);
    expect(cancelledResult.series.every(s => s.status === 'error' && s.errorCode === 'UNAVAILABLE')).toBe(true);
  });

  test('FakeDatabaseMetricsAdapter is deterministic with injected clock and supports all scenarios without network calls', async () => {
    const fake = new FakeDatabaseMetricsAdapter({
      now: () => new Date('2026-11-27T15:00:00.000Z'),
    });

    const ok = await fake.read(sampleTarget, '24h');
    expect(ok.fetchedAt).toBe('2026-11-27T15:00:00.000Z');
    expect(ok.alignmentPeriodSeconds).toBe(900);
    expect(ok.series.find(s => s.key === 'cpu')?.status).toBe('ok');
    expect(fake.calls).toHaveLength(1);

    fake.setScenario('partial_error', sampleTarget.id);
    const partial = await fake.read(sampleTarget, '1h');
    expect(partial.series.find(s => s.key === 'disk')?.status).toBe('error');
    expect(partial.series.find(s => s.key === 'cpu')?.status).toBe('ok');

    fake.setScenario('replication_inactive', sampleTarget.id);
    const inactive = await fake.read(sampleTarget, '1h');
    expect(inactive.series.find(s => s.key === 'replicationLag')?.replicationInactive).toBe(true);

    fake.setScenario('permission_denied', sampleTarget.id);
    await expect(fake.read(sampleTarget, '1h')).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
      status: 403,
    });
  });

  test('cancels real GcpUserTokenProvider Google requests on shared deadline expiry and caller abort', async () => {
    const iamSignals: Array<AbortSignal | undefined> = [];
    const slowIamFetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      iamSignals.push(init?.signal ?? undefined);
      return new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => {
          resolve(new Response(JSON.stringify({ accessToken: 'late-token' }), { status: 200 }));
        }, 400);
        init?.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(init.signal?.reason ?? new DOMException('Aborted', 'AbortError'));
          },
          { once: true },
        );
      });
    }) as unknown as typeof fetch;

    // 1. Shared deadline (40ms) cancels the slow Google request promptly instead of waiting 400ms.
    const realProvider = new GcpUserTokenProvider({
      fetchImpl: slowIamFetch,
      accessToken: 'runtime-tok',
    });
    const deadlineAdapter = new GcpDatabaseMetricsAdapter({
      tokenProvider: realProvider,
      sharedDeadlineMs: 40,
      perRequestTimeoutMs: 500,
    });

    const startMs = Date.now();
    const deadlineRes = await deadlineAdapter.read(sampleTarget, '1h');
    const elapsedMs = Date.now() - startMs;
    expect(elapsedMs).toBeLessThan(200);
    expect(iamSignals.length).toBeGreaterThan(0);
    expect(iamSignals.every(sig => sig?.aborted === true)).toBe(true);
    expect(deadlineRes.series.every(s => s.status === 'error' && s.errorCode === 'UNAVAILABLE')).toBe(true);

    // 2. Caller AbortController aborts the slow Google request immediately.
    iamSignals.length = 0;
    const callerController = new AbortController();
    const callerProvider = new GcpUserTokenProvider({
      fetchImpl: slowIamFetch,
      accessToken: 'runtime-tok',
    });
    const callerAdapter = new GcpDatabaseMetricsAdapter({
      tokenProvider: callerProvider,
      sharedDeadlineMs: 5000,
      perRequestTimeoutMs: 5000,
    });

    setTimeout(() => callerController.abort(new DOMException('Caller cancelled', 'AbortError')), 25);
    const abortStartMs = Date.now();
    const abortRes = await callerAdapter.read(sampleTarget, '1h', callerController.signal);
    const abortElapsedMs = Date.now() - abortStartMs;
    expect(abortElapsedMs).toBeLessThan(200);
    expect(iamSignals.length).toBeGreaterThan(0);
    expect(iamSignals.every(sig => sig?.aborted === true)).toBe(true);
    expect(abortRes.series.every(s => s.status === 'error' && s.errorCode === 'UNAVAILABLE')).toBe(true);
  });
});
