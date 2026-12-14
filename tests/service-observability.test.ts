import { expect, test, vi } from 'vitest';
import { getServiceObservability } from '../apps/web/src/service-observability-api';
import { GcpApiError } from '../packages/gcp/src/gcp-api-error';
import { GcpUserTokenProvider } from '../packages/gcp/src/gcp-token-provider';
import { GcpServiceObservability } from '../packages/gcp/src/gcp-service-observability';

const target = { projectId: 'sandbox-project', region: 'europe-west1', serviceName: 'checkout' };
const now = new Date('2026-11-28T10:00:00.000Z');
const resource = (revision_name: string) => ({ labels: { revision_name } });

test('combines revision request classes across Monitoring pages and uses a window-wide latency percentile', async () => {
  const provider = new GcpUserTokenProvider();
  const request = vi.spyOn(provider, 'requestJson').mockImplementation(async (project, url) => {
    expect(project).toBe(target.projectId);
    const params = new URL(url).searchParams;
    const filter = params.get('filter');
    expect(filter).toContain('resource.type="cloud_run_revision"');
    expect(filter).toContain('resource.labels.project_id="sandbox-project"');
    expect(filter).toContain('resource.labels.location="europe-west1"');
    expect(filter).toContain('resource.labels.service_name="checkout"');
    expect(params.get('interval.startTime')).toBe('2026-11-28T09:00:00.000Z');
    expect(params.get('interval.endTime')).toBe(now.toISOString());
    expect(params.get('aggregation.alignmentPeriod')).toBe('3600s');
    expect(params.get('aggregation.perSeriesAligner')).toBe('ALIGN_SUM');
    expect(params.getAll('aggregation.groupByFields')).toContain('resource.labels.revision_name');
    if (filter?.includes('request_latencies')) {
      expect(params.get('aggregation.crossSeriesReducer')).toBe('REDUCE_PERCENTILE_95');
      return { timeSeries: [{ resource: resource('checkout-00001'), points: [{ value: { doubleValue: 47.5 } }] }] };
    }
    expect(params.get('aggregation.crossSeriesReducer')).toBe('REDUCE_SUM');
    expect(params.getAll('aggregation.groupByFields')).toContain('metric.labels.response_code_class');
    const point = (revision: string, response_code_class: string, int64Value: string) => ({
      resource: resource(revision), metric: { labels: { response_code_class } }, points: [{ value: { int64Value } }],
    });
    if (!params.has('pageToken')) {
      return { timeSeries: [point('checkout-00001', '2xx', '90')], nextPageToken: 'page+' };
    }
    expect(params.get('pageToken')).toBe('page+');
    return { timeSeries: [point('checkout-00001', '5xx', '10'), point('checkout-00002', '2xx', '0')] };
  });
  expect(await new GcpServiceObservability(provider).readMetrics(target, '1h', undefined, now)).toMatchObject({
    requestStatus: 'ok', latencyStatus: 'ok',
    revisions: [
      { revisionName: 'checkout-00001', requestCount: 100, errorRate: 0.1, p95LatencyMs: 47.5 },
      { revisionName: 'checkout-00002', requestCount: 0, errorRate: null, p95LatencyMs: null },
    ],
  });
  expect(request).toHaveBeenCalledTimes(3);
});

test('distinguishes missing metric samples from permission denial', async () => {
  const provider = new GcpUserTokenProvider();
  vi.spyOn(provider, 'requestJson').mockImplementation(async (_project, url) => {
    if (new URL(url).searchParams.get('filter')?.includes('request_latencies')) {
      throw new GcpApiError('forbidden', 403, url);
    }
    return {};
  });
  expect(await new GcpServiceObservability(provider).readMetrics(target, '15m', undefined, now)).toMatchObject({
    requestStatus: 'no_data', latencyStatus: 'permission_denied', revisions: [],
  });
});

test('filters Service logs in Cloud Logging and preserves empty pages with a next token', async () => {
  const provider = new GcpUserTokenProvider();
  const request = vi.spyOn(provider, 'requestJson').mockImplementation(async (_project, _url, init) => {
    const body = JSON.parse(String(init?.body));
    expect(body).toMatchObject({ resourceNames: ['projects/sandbox-project'], orderBy: 'timestamp desc', pageSize: 50 });
    expect(body.filter).toBe([
      'resource.type="cloud_run_revision"',
      'resource.labels.project_id="sandbox-project"',
      'resource.labels.location="europe-west1"',
      'resource.labels.service_name="checkout"',
      'timestamp>="2026-11-28T09:00:00.000Z"',
      'timestamp<="2026-11-28T10:00:00.000Z"',
      'resource.labels.revision_name="checkout-00001"',
      'severity>=WARNING',
    ].join(' AND '));
    if (!body.pageToken) return { nextPageToken: 'older+logs=' };
    expect(body.pageToken).toBe('older+logs=');
    return { entries: [
      { resource: resource('checkout-00001'), severity: 'CRITICAL', timestamp: now.toISOString(), textPayload: 'Database unavailable' },
    ] };
  });
  const adapter = new GcpServiceObservability(provider);
  const query = { startTime: '2026-11-28T09:00:00.000Z', endTime: now.toISOString(),
    revisionName: 'checkout-00001', severity: 'warnings' as const };
  const firstPage = await adapter.readLogs(target, query);
  expect(firstPage).toEqual({ entries: [], nextPageToken: 'older+logs=' });
  expect(await adapter.readLogs(target, { ...query, pageToken: firstPage.nextPageToken })).toMatchObject({
    entries: [{ severity: 'ERROR', message: 'Database unavailable', revisionName: 'checkout-00001' }],
  });
  expect(request).toHaveBeenCalledTimes(2);
});

test.each(['managed', 'external'])('validates %s observability windows and filters before reading GCP', async origin => {
  const id = 'd31448d8-68eb-4fec-bcd4-52759128a6ac';
  const root = 'http://localhost/api/services';
  const end = new Date(Date.now() - 60_000);
  const start = new Date(end.getTime() - 60_000);
  const logParams = new URLSearchParams({ startTime: start.toISOString(), endTime: end.toISOString(), revisionName: 'revision" OR true' });
  expect((await getServiceObservability(new Request(`${root}/metrics?window=4321`), origin, id, 'metrics')).status).toBe(400);
  expect((await getServiceObservability(new Request(`${root}/logs?${logParams}`), origin, id, 'logs')).status).toBe(400);
});
