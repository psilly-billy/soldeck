import { SERVICE_OBSERVATION_WINDOWS, type ServiceLogQuery, type ServiceMetricSnapshot, type ServiceMetricStatus, type ServiceObservationTarget, type ServiceObservationWindow } from '../../core/src/service-observability';
import { fetchCloudLogPage } from './gcp-cloud-logging';
import { GcpApiError } from './gcp-api-error';
import { GcpCredentialsError } from './gcp-user-credentials';
import { GcpUserTokenProvider } from './gcp-token-provider';

interface TimeSeries {
  resource?: { labels?: Record<string, string> };
  metric?: { labels?: Record<string, string> };
  points?: Array<{ value?: { int64Value?: string; doubleValue?: number } }>;
}

interface MonitoringPage {
  timeSeries?: TimeSeries[];
  nextPageToken?: string;
  executionErrors?: unknown[];
}

function serviceFilter(target: ServiceObservationTarget) {
  return [
    'resource.type="cloud_run_revision"',
    `resource.labels.project_id=${JSON.stringify(target.projectId)}`,
    `resource.labels.location=${JSON.stringify(target.region)}`,
    `resource.labels.service_name=${JSON.stringify(target.serviceName)}`,
  ];
}

export class GcpServiceObservability {
  constructor(private readonly provider = new GcpUserTokenProvider()) {}

  readLogs(target: ServiceObservationTarget, query: ServiceLogQuery, signal?: AbortSignal) {
    const filter = [
      ...serviceFilter(target),
      `timestamp>=${JSON.stringify(query.startTime)}`,
      `timestamp<=${JSON.stringify(query.endTime)}`,
    ];
    if (query.revisionName) filter.push(`resource.labels.revision_name=${JSON.stringify(query.revisionName)}`);
    if (query.severity !== 'all') filter.push(`severity>=${query.severity === 'warnings' ? 'WARNING' : 'ERROR'}`);
    return fetchCloudLogPage(this.provider, target.projectId, filter.join(' AND '), 50, query.pageToken, signal);
  }

  async readMetrics(
    target: ServiceObservationTarget, window: ServiceObservationWindow, signal?: AbortSignal, now = new Date(),
  ): Promise<ServiceMetricSnapshot> {
    const periodSeconds = SERVICE_OBSERVATION_WINDOWS[window] * 60;
    const endTime = new Date(Math.floor(now.getTime() / 60_000) * 60_000).toISOString();
    const startTime = new Date(Date.parse(endTime) - periodSeconds * 1000).toISOString();
    const requestSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000);
    const readSeries = async (latency: boolean): Promise<{ status: ServiceMetricStatus; series: TimeSeries[] }> => {
      const suffix = latency ? 'request_latencies' : 'request_count';
      const params = new URLSearchParams({
        filter: [`metric.type="run.googleapis.com/${suffix}"`, ...serviceFilter(target)].join(' AND '),
        'interval.startTime': startTime,
        'interval.endTime': endTime,
        'aggregation.alignmentPeriod': `${periodSeconds}s`,
        'aggregation.perSeriesAligner': 'ALIGN_SUM',
        'aggregation.crossSeriesReducer': latency ? 'REDUCE_PERCENTILE_95' : 'REDUCE_SUM',
        'aggregation.groupByFields': 'resource.labels.revision_name',
        view: 'FULL',
        pageSize: '1000',
      });
      if (!latency) params.append('aggregation.groupByFields', 'metric.labels.response_code_class');
      const series: TimeSeries[] = [];
      try {
        for (let page = 0; page < 8; page += 1) {
          const url = `https://monitoring.googleapis.com/v3/projects/${encodeURIComponent(target.projectId)}/timeSeries?${params}`;
          const result = await this.provider.requestJson<MonitoringPage>(target.projectId, url, { signal: requestSignal });
          if (result.executionErrors?.length) break;
          series.push(...(result.timeSeries ?? []));
          if (!result.nextPageToken) return { status: 'ok', series };
          params.set('pageToken', result.nextPageToken);
        }
      } catch (error) {
        if ((error instanceof GcpApiError || error instanceof GcpCredentialsError) && (error.status === 401 || error.status === 403)) {
          return { status: 'permission_denied', series: [] };
        }
      }
      return { status: 'unavailable', series: [] };
    };

    const [requests, latency] = await Promise.all([readSeries(false), readSeries(true)]);
    const counts = new Map<string, { requestCount: number; errors: number; classified: boolean }>();
    for (const series of requests.series) {
      const revisionName = series.resource?.labels?.revision_name;
      if (!revisionName) continue;
      const codeClass = series.metric?.labels?.response_code_class;
      for (const point of series.points ?? []) {
        const count = Number(point.value?.int64Value);
        if (!Number.isSafeInteger(count) || count < 0) continue;
        const summary = counts.get(revisionName) ?? { requestCount: 0, errors: 0, classified: true };
        summary.requestCount += count;
        summary.errors += codeClass === '5xx' ? count : 0;
        summary.classified &&= count === 0 || /^[1-5]xx$/.test(codeClass ?? '');
        counts.set(revisionName, summary);
      }
    }
    const percentiles = new Map<string, number>();
    for (const series of latency.series) {
      const revisionName = series.resource?.labels?.revision_name;
      const points = (series.points ?? []).flatMap(point => {
        const value = point.value?.doubleValue;
        return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? [value] : [];
      });
      // The query reduces the entire selected interval into one distribution per revision.
      if (revisionName && points.length === 1) percentiles.set(revisionName, points[0]);
    }
    return {
      startTime,
      endTime,
      requestStatus: requests.status === 'ok' && counts.size === 0 ? 'no_data' : requests.status,
      latencyStatus: latency.status === 'ok' && percentiles.size === 0 ? 'no_data' : latency.status,
      revisions: [...new Set([...counts.keys(), ...percentiles.keys()])].sort().map(revisionName => {
        const count = counts.get(revisionName);
        return {
          revisionName,
          requestCount: count?.requestCount ?? null,
          errorRate: count?.classified && count.requestCount > 0 ? count.errors / count.requestCount : null,
          p95LatencyMs: percentiles.get(revisionName) ?? null,
        };
      }),
    };
  }
}
