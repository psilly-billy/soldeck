'use client';

import { useEffect, useRef, useState } from 'react';
import type { DatabaseEngine } from '../../../../../packages/core/src/database-engines';
import {
  DATABASE_METRIC_ERROR_MESSAGES,
  DATABASE_METRICS_WINDOWS,
  type DatabaseMetricSeries,
  type DatabaseMetricsResponse,
  type DatabaseMetricsWindow,
} from '../../../../../packages/core/src/database-metrics';
import { RelativeTime } from '@/components/relative-time';
import { DetailErrorState, DetailLoadingState } from '@/components/resource-detail/detail-states';
import { useDetailRefresh } from '@/components/resource-detail/resource-detail-layout';
import { Button } from '@/components/ui/button';
import { ApiError, errorMessage, fetchJson, isAbortError } from '@/lib/api';
import { cn } from 'cn';
import {
  buildSparklineGeometry,
  databaseMetricLevel,
  formatMetricValue,
  metricCardMeta,
} from './database-metrics-model';
import { InlineAlert, StatusPill, TEXT_TONE } from './primitives';

function MetricSparkline({
  series,
  engine,
  startTime,
  endTime,
  alignmentPeriodSeconds,
  toneClass,
}: {
  series: DatabaseMetricSeries;
  engine?: DatabaseEngine;
  startTime: string;
  endTime: string;
  alignmentPeriodSeconds: number;
  toneClass?: string;
}) {
  const meta = metricCardMeta(series.key, engine);
  const geometry = buildSparklineGeometry(series.points, 240, 56, {
    startTime,
    endTime,
    alignmentPeriodSeconds,
  });

  if (geometry.kind === 'empty') {
    return (
      <div className="flex h-14 items-center justify-center rounded border border-dashed border-border text-xs text-muted-foreground">
        No aligned samples
      </div>
    );
  }

  const ariaLabel = `${meta.label} sparkline: current ${formatMetricValue(series.current, series.unit)}, min ${formatMetricValue(series.min, series.unit)}, avg ${formatMetricValue(series.avg, series.unit)}, max ${formatMetricValue(series.max, series.unit)}.`;

  return (
    <svg
      role="img"
      aria-label={ariaLabel}
      viewBox={`0 0 ${geometry.width} ${geometry.height}`}
      className={cn('h-14 w-full rounded bg-muted/25', toneClass ?? 'text-primary')}
      preserveAspectRatio="none"
    >
      {geometry.kind === 'single' ? (
        <>
          <line
            x1="4"
            y1={geometry.point.y}
            x2={geometry.width - 4}
            y2={geometry.point.y}
            stroke="currentColor"
            strokeOpacity="0.25"
            strokeDasharray="3 3"
            strokeWidth="1"
          />
          <circle cx={geometry.point.x} cy={geometry.point.y} r="3.5" fill="currentColor" />
        </>
      ) : (
        geometry.segments.map((segment, index) =>
          segment.length === 1 ? (
            <circle
              key={`dot-${index}-${segment[0].timestamp}`}
              cx={segment[0].x}
              cy={segment[0].y}
              r="3"
              fill="currentColor"
            />
          ) : (
            <polyline
              key={`seg-${index}-${segment[0].timestamp}`}
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              points={segment.map(point => `${point.x},${point.y}`).join(' ')}
            />
          ),
        )
      )}
    </svg>
  );
}

function MetricCard({
  series,
  engine,
  startTime,
  endTime,
  alignmentPeriodSeconds,
}: {
  series: DatabaseMetricSeries;
  engine?: DatabaseEngine;
  startTime: string;
  endTime: string;
  alignmentPeriodSeconds: number;
}) {
  const meta = metricCardMeta(series.key, engine);
  const errorText = series.errorCode
    ? DATABASE_METRIC_ERROR_MESSAGES[series.errorCode]
    : 'Metric could not be loaded.';
  const usage = databaseMetricLevel(series);
  const toneClass = usage.tone ? TEXT_TONE[usage.tone] : undefined;

  return (
    <article
      className={cn(
        'grid gap-2.5 rounded-lg border bg-card p-3.5',
        usage.tone === 'danger' ? 'border-destructive/40' : usage.tone === 'warning' ? 'border-warning/40' : 'border-border',
      )}
      data-metric={series.key}
      data-metric-level={usage.level}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h4 className="text-xs font-semibold tracking-tight text-foreground">{meta.label}</h4>
          <p className="text-[11px] text-muted-foreground">{meta.description}</p>
        </div>
        {series.status === 'ok' && (
          <div className="grid justify-items-end gap-1 text-right">
            <p className={cn('font-mono text-base font-semibold', toneClass ?? 'text-foreground')}>
              {formatMetricValue(series.current, series.unit)}
            </p>
            {usage.tone && usage.label && (
              <StatusPill tone={usage.tone} title={usage.hint ?? undefined}>
                {usage.label}
                <span className="sr-only">. {usage.hint}</span>
              </StatusPill>
            )}
            {series.currentAt && (
              <p className="text-[10px] text-muted-foreground">
                <RelativeTime value={series.currentAt} />
              </p>
            )}
          </div>
        )}
        {series.status === 'empty' && <StatusPill tone="neutral">No data</StatusPill>}
        {series.status === 'not_applicable' && (
          <StatusPill tone="neutral">
            {series.replicationInactive ? 'Replication inactive' : 'Not applicable'}
          </StatusPill>
        )}
        {series.status === 'error' && <StatusPill tone="warning">Unavailable</StatusPill>}
      </div>

      {series.status === 'error' ? (
        <InlineAlert tone="warning">{errorText}</InlineAlert>
      ) : series.status === 'not_applicable' ? (
        <p className="text-xs leading-relaxed text-muted-foreground">
          {series.replicationInactive
            ? 'Cloud SQL reports replication is currently inactive for this instance.'
            : 'No replication lag samples were reported for this instance in the selected window.'}
        </p>
      ) : series.status === 'empty' ? (
        <p className="text-xs leading-relaxed text-muted-foreground">
          No aligned samples were returned by Cloud Monitoring for this window.
        </p>
      ) : (
        <>
          <MetricSparkline
            series={series}
            engine={engine}
            startTime={startTime}
            endTime={endTime}
            alignmentPeriodSeconds={alignmentPeriodSeconds}
            toneClass={toneClass}
          />
          <dl className="grid grid-cols-3 gap-2 border-t border-border/70 pt-2 text-[11px]">
            <div>
              <dt className="text-muted-foreground">Min</dt>
              <dd className="font-mono font-medium">{formatMetricValue(series.min, series.unit)}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Avg</dt>
              <dd className="font-mono font-medium">{formatMetricValue(series.avg, series.unit)}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">Max</dt>
              <dd className="font-mono font-medium">{formatMetricValue(series.max, series.unit)}</dd>
            </div>
          </dl>
          {series.replicationInactive && (
            <p className="text-[11px] text-amber-700 dark:text-amber-300">
              Latest sample reported inactive replication; negative sentinel values are excluded from summary statistics.
            </p>
          )}
        </>
      )}
    </article>
  );
}

export function DatabaseMetricsPanel({
  databaseId,
  engine,
  refreshKey = 0,
}: {
  databaseId: string;
  engine?: DatabaseEngine;
  refreshKey?: number;
}) {
  const [window, setWindow] = useState<DatabaseMetricsWindow>('1h');
  const [reload, setReload] = useState(0);
  // The page header's Refresh re-reads the metrics; there is no second Refresh here.
  const { refreshKey: detailRefreshKey } = useDetailRefresh();
  const [state, setState] = useState<{
    key: string;
    loading: boolean;
    data: DatabaseMetricsResponse | null;
    error: string;
    permissionDenied: boolean;
  }>({
    key: '',
    loading: true,
    data: null,
    error: '',
    permissionDenied: false,
  });
  const requestSeq = useRef(0);

  const selectionKey = `${databaseId}:${window}`;

  useEffect(() => {
    const seq = ++requestSeq.current;
    const controller = new AbortController();
    setState(prev => ({
      key: selectionKey,
      loading: true,
      data: prev.key === selectionKey ? prev.data : null,
      error: '',
      permissionDenied: false,
    }));

    const url = `/api/databases/${encodeURIComponent(databaseId)}/metrics?window=${encodeURIComponent(window)}`;
    void fetchJson<DatabaseMetricsResponse>(url, { signal: controller.signal }).then(
      data => {
        // Guard against stale responses from previous resource/window selections.
        if (controller.signal.aborted || requestSeq.current !== seq) return;
        setState({
          key: selectionKey,
          loading: false,
          data,
          error: '',
          permissionDenied: false,
        });
      },
      failure => {
        if (controller.signal.aborted || isAbortError(failure) || requestSeq.current !== seq) return;
        const permissionDenied = failure instanceof ApiError && failure.status === 403;
        setState({
          key: selectionKey,
          loading: false,
          data: null,
          error: errorMessage(failure, 'Cloud Monitoring metrics could not be loaded.'),
          permissionDenied,
        });
      },
    );

    return () => controller.abort();
  }, [databaseId, window, reload, refreshKey, detailRefreshKey, selectionKey]);

  const activeData = state.key === selectionKey ? state.data : null;

  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex items-center gap-1 rounded-lg border border-border bg-muted/40 p-0.5" role="group" aria-label="Metrics time window">
          {DATABASE_METRICS_WINDOWS.map(option => (
            <Button
              key={option}
              type="button"
              size="xs"
              variant={window === option ? 'secondary' : 'ghost'}
              aria-pressed={window === option}
              onClick={() => setWindow(option)}
            >
              {option}
            </Button>
          ))}
        </div>
      </div>

      {state.loading && !activeData && (
        <DetailLoadingState>Loading Cloud Monitoring metrics ({window})…</DetailLoadingState>
      )}

      {state.error && (
        state.permissionDenied ? (
          <InlineAlert tone="warning" title="Cloud Monitoring permission required">{state.error}</InlineAlert>
        ) : (
          <DetailErrorState
            title="Could not load metrics"
            cause={state.error}
            onRetry={() => setReload(current => current + 1)}
            retrying={state.loading}
          />
        )
      )}

      {activeData && (
        <>
          <p className="text-xs text-muted-foreground">
            Averaged over {activeData.alignmentPeriodSeconds}-second intervals, so very short peaks may not show.
          </p>
          <div className="grid gap-3 sm:grid-cols-2">
            {activeData.series.map(series => (
              <MetricCard
                key={series.key}
                series={series}
                engine={engine}
                startTime={activeData.startTime}
                endTime={activeData.endTime}
                alignmentPeriodSeconds={activeData.alignmentPeriodSeconds}
              />
            ))}
          </div>
        </>
      )}
    </div>
  );
}
