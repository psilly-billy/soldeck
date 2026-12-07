'use client';

import { useEffect, useRef, useState } from 'react';
import { ScrollText } from 'lucide-react';
import { cn } from 'cn';
import {
  SERVICE_OBSERVATION_WINDOWS, type ServiceLogPage, type ServiceLogQuery, type ServiceLogSeverity,
  type ServiceMetricSnapshot, type ServiceMetricStatus, type ServiceObservationWindow,
} from '../../../../../packages/core/src/service-observability';
import { RelativeTime } from '@/components/relative-time';
import { DetailEmptyState, DetailErrorState, DetailLoadingState } from '@/components/resource-detail/detail-states';
import { useDetailRefresh } from '@/components/resource-detail/resource-detail-layout';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { Button } from '@/components/ui/button';
import { FilterChips } from '@/components/workspace/live-activity';
import { InlineAlert, Panel } from '@/components/workspace/primitives';
import { errorMessage, fetchJson } from '@/lib/api';

const WINDOWS: Record<ServiceObservationWindow, string> = {
  '15m': 'Last 15 minutes', '1h': 'Last hour', '6h': 'Last 6 hours', '24h': 'Last 24 hours',
};

function WindowSelect({ label, value, onChange }: {
  label: string; value: ServiceObservationWindow; onChange(value: ServiceObservationWindow): void;
}) {
  return (
    <label className="flex items-center gap-2 text-xs text-muted-foreground">
      <span>Time window</span>
      <NativeSelect aria-label={label} value={value} onChange={event => onChange(event.target.value as ServiceObservationWindow)}
        className="h-8 text-xs">
        {Object.entries(WINDOWS).map(([key, text]) => <NativeSelectOption key={key} value={key}>{text}</NativeSelectOption>)}
      </NativeSelect>
    </label>
  );
}

const severityColors = {
  DEBUG: 'border-transparent bg-muted/70 text-muted-foreground',
  INFO: 'border-border bg-muted text-foreground/70',
  WARNING: 'border-warning/30 bg-warning/10 text-warning',
  ERROR: 'border-destructive/25 bg-destructive/10 text-destructive',
};

export function ServiceLogs({ endpoint, revision, revisionOptions, onRevisionChange }: {
  endpoint: string; revision: string; revisionOptions: readonly string[]; onRevisionChange(revision: string): void;
}) {
  const [severity, setSeverity] = useState<ServiceLogSeverity>('all');
  const [window, setWindow] = useState<ServiceObservationWindow>('1h');
  // The page header's Refresh re-reads the logs; there is no second Refresh here.
  const { refreshKey } = useDetailRefresh();
  const [retry, setRetry] = useState(0);
  const refresh = `${refreshKey}/${retry}`;
  const [result, setResult] = useState<{ key: string; query: ServiceLogQuery; page: ServiceLogPage }>();
  const [failure, setFailure] = useState<{ key: string; message: string }>();
  const [busy, setBusy] = useState(false);
  const requestRef = useRef<AbortController | null>(null);
  const key = JSON.stringify([endpoint, revision, severity, window, refresh]);
  const active = result?.key === key ? result : undefined;
  const error = failure?.key === key ? failure.message : undefined;

  useEffect(() => {
    const controller = new AbortController();
    requestRef.current = controller;
    const now = Date.now();
    const query = {
      startTime: new Date(now - SERVICE_OBSERVATION_WINDOWS[window] * 60_000).toISOString(),
      endTime: new Date(now).toISOString(),
      severity,
      revisionName: revision || undefined,
    };
    void fetchLogPage(endpoint, query, controller.signal).then(page => {
      if (!controller.signal.aborted) setResult({ key, query, page });
    }).catch(err => {
      if (!controller.signal.aborted) setFailure({ key, message: errorMessage(err, 'Could not load Service logs.') });
    });
    return () => {
      controller.abort();
      requestRef.current?.abort();
      requestRef.current = null;
    };
  }, [endpoint, key, revision, severity, window]);

  async function loadMore() {
    const pageToken = active?.page.nextPageToken;
    if (!active || !pageToken || busy) return;
    const controller = new AbortController();
    requestRef.current = controller;
    setBusy(true);
    setFailure(undefined);
    try {
      const page = await fetchLogPage(endpoint, active.query, controller.signal, pageToken);
      if (!controller.signal.aborted) {
        setResult({ key, query: active.query, page: {
          entries: [...active.page.entries, ...page.entries], nextPageToken: page.nextPageToken,
        } });
      }
    } catch (err) {
      if (!controller.signal.aborted) setFailure({ key, message: errorMessage(err, 'Could not load more Service logs.') });
    } finally {
      setBusy(false);
    }
  }

  const entries = Array.isArray(active?.page?.entries) ? active.page.entries : [];
  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          <span>Revision</span>
          <NativeSelect aria-label="Filter logs by revision" value={revision}
            onChange={event => onRevisionChange(event.target.value)} className="h-8 w-56 font-mono text-xs">
            <NativeSelectOption value="">All revisions</NativeSelectOption>
            {revisionOptions.map(name => <NativeSelectOption key={name} value={name}>{name}</NativeSelectOption>)}
          </NativeSelect>
        </label>
        {revision && (
          <Button type="button" variant="ghost" size="xs" onClick={() => onRevisionChange('')}>Clear revision filter</Button>
        )}
        <WindowSelect label="Log time window" value={window} onChange={setWindow} />
      </div>
      <FilterChips<ServiceLogSeverity> label="Filter logs by severity" value={severity} onChange={setSeverity}
        options={[{ value: 'all', label: 'All' }, { value: 'warnings', label: 'Warnings & errors' }, { value: 'errors', label: 'Errors' }]} />
      {error && (active ? (
        <InlineAlert tone="warning" title="Could not load more logs">{error}</InlineAlert>
      ) : (
        <DetailErrorState title="Cloud Logging unavailable" cause={error} onRetry={() => setRetry(current => current + 1)} />
      ))}
      {!active && !error && <DetailLoadingState>Loading logs</DetailLoadingState>}
      {active && entries.length === 0 && !active.page.nextPageToken && (
        <DetailEmptyState icon={<ScrollText size={18} aria-hidden="true" />} title="No logs returned"
          cause="Cloud Logging returned no entries for this time window and filter." />
      )}
      {active && entries.length > 0 && (
        <Panel className="overflow-hidden">
          <ol tabIndex={0} aria-label="Service log entries" className="max-h-[34rem] divide-y divide-border/70 overflow-y-auto">
            {entries.map((entry, index) => (
              <li key={`${entry.timestamp}/${index}`} className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-2.5 gap-y-1 px-3.5 py-2 sm:grid-cols-[auto_auto_minmax(0,1fr)]">
                <RelativeTime value={entry.timestamp} mode="stamp" className="text-[11px] text-muted-foreground" />
                <span className={cn('justify-self-start rounded-md border px-1 font-mono text-[10px] font-semibold', severityColors[entry.severity])}>
                  {entry.severity}
                </span>
                <div className="col-span-2 min-w-0 font-mono sm:col-span-1">
                  {entry.revisionName && !revision && <p className="text-[10px] text-muted-foreground">{entry.revisionName}</p>}
                  <p className="whitespace-pre-wrap break-words text-xs leading-5">{entry.message}</p>
                </div>
              </li>
            ))}
          </ol>
        </Panel>
      )}
      {active?.page.nextPageToken && (
        <Button type="button" size="sm" variant="outline" className="justify-self-start" disabled={busy} onClick={() => void loadMore()}>
          {busy ? 'Loading logs…' : 'Load older logs'}
        </Button>
      )}
    </div>
  );
}

function fetchLogPage(endpoint: string, query: ServiceLogQuery, signal: AbortSignal, pageToken?: string) {
  const params = new URLSearchParams({ startTime: query.startTime, endTime: query.endTime, severity: query.severity });
  if (query.revisionName) params.set('revisionName', query.revisionName);
  if (pageToken) params.set('pageToken', pageToken);
  return fetchJson<ServiceLogPage>(`${endpoint}/logs?${params}`, { signal });
}

function metricIssue(status: ServiceMetricStatus) {
  if (status === 'permission_denied') return 'Cloud Monitoring read permission is missing.';
  if (status === 'unavailable') return 'Cloud Monitoring could not return this metric.';
  if (status === 'no_data') return 'Cloud Monitoring returned no data for this window.';
  return null;
}

export function ServiceMetrics({ endpoint, revisionOptions }: { endpoint: string; revisionOptions: readonly string[] }) {
  const [window, setWindow] = useState<ServiceObservationWindow>('1h');
  // The page header's Refresh re-reads the metrics; there is no second Refresh here.
  const { refreshKey } = useDetailRefresh();
  const [retry, setRetry] = useState(0);
  const refresh = `${refreshKey}/${retry}`;
  const [response, setResponse] = useState<{ key: string; data?: ServiceMetricSnapshot; error?: string }>();
  const key = JSON.stringify([endpoint, window, refresh]);
  const current = response?.key === key ? response : undefined;
  const data = current?.data;
  useEffect(() => {
    const controller = new AbortController();
    void fetchJson<ServiceMetricSnapshot>(`${endpoint}/metrics?window=${window}`, { signal: controller.signal })
      .then(result => { if (!controller.signal.aborted) setResponse({ key, data: result }); })
      .catch(err => {
        if (!controller.signal.aborted) setResponse({ key, error: errorMessage(err, 'Could not load revision metrics.') });
      });
    return () => controller.abort();
  }, [endpoint, key, window]);
  const results = new Map((Array.isArray(data?.revisions) ? data.revisions : []).map(revision => [revision.revisionName, revision]));
  const names = [...new Set([...revisionOptions, ...results.keys()])];
  const requestIssue = data && metricIssue(data.requestStatus);
  const latencyIssue = data && metricIssue(data.latencyStatus);
  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <WindowSelect label="Metrics time window" value={window} onChange={setWindow} />
      </div>
      {!current && <DetailLoadingState>Loading revision metrics</DetailLoadingState>}
      {current?.error && (
        <DetailErrorState title="Service metrics unavailable" cause={current.error} onRetry={() => setRetry(value => value + 1)} />
      )}
      {data && (
        <>
          <p className="text-xs text-muted-foreground">
            Requests that reached a Cloud Run revision. Cloud Monitoring can take a few minutes to report recent traffic.
          </p>
          {requestIssue && <InlineAlert tone="info" title="Request count and 5xx rate">{requestIssue}</InlineAlert>}
          {latencyIssue && <InlineAlert tone="info" title="p95 latency">{latencyIssue}</InlineAlert>}
          {names.length > 0 && (
            <Panel className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-border text-muted-foreground">
                  <tr>
                    <th scope="col" className="p-3">Revision</th>
                    <th scope="col" className="p-3 text-right">Requests</th>
                    <th scope="col" className="p-3 text-right">5xx rate</th>
                    <th scope="col" className="p-3 text-right">p95 latency</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {names.map(name => {
                    const metrics = results.get(name);
                    return (
                      <tr key={name}>
                        <th scope="row" className="p-3 font-mono font-medium">{name}</th>
                        <td className="p-3 text-right tabular-nums">{metrics?.requestCount?.toLocaleString() ?? 'No data'}</td>
                        <td className="p-3 text-right tabular-nums">{metrics?.errorRate == null ? 'No data' : `${(metrics.errorRate * 100).toFixed(2)}%`}</td>
                        <td className="p-3 text-right tabular-nums">{metrics?.p95LatencyMs == null ? 'No data' : `${metrics.p95LatencyMs.toFixed(1)} ms`}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </Panel>
          )}
        </>
      )}
    </div>
  );
}
