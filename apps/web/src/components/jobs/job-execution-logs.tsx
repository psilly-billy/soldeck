'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { LoaderCircle, ScrollText } from 'lucide-react';
import type { ExternalResourceLogEntry, JobDetail, JobExecution, JobLogPage, JobLogSeverity } from '@soldeck/core';
import { DetailEmptyState, DetailErrorState, DetailLoadingState } from '@/components/resource-detail/detail-states';
import { useDetailRefresh } from '@/components/resource-detail/resource-detail-layout';
import { Button } from '@/components/ui/button';
import { InlineAlert, Panel } from '@/components/workspace/primitives';
import { isAbortError, jobFetchJson } from './job-api';

const DEFAULT_LIMIT = 50;
const DAY_MS = 24 * 60 * 60 * 1000;

function resolveWindow(execution: JobExecution): { startTime: string; endTime: string } {
  const endMs = execution.completionTime && Number.isFinite(Date.parse(execution.completionTime))
    ? Date.parse(execution.completionTime)
    : Date.now();
  const startMs = execution.startTime && Number.isFinite(Date.parse(execution.startTime))
    ? Math.max(Date.parse(execution.startTime) - 60_000, endMs - 7 * DAY_MS)
    : endMs - DAY_MS;
  return {
    startTime: new Date(Math.min(startMs, endMs)).toISOString(),
    endTime: new Date(endMs).toISOString(),
  };
}

export function JobExecutionLogsPanel({
  detail,
  execution,
}: {
  detail: JobDetail;
  execution: JobExecution | null;
}) {
  const [severity, setSeverity] = useState<JobLogSeverity>('all');
  const [entries, setEntries] = useState<ExternalResourceLogEntry[]>([]);
  const [nextPageToken, setNextPageToken] = useState<string | null>(null);
  const [windowBounds, setWindowBounds] = useState<{ startTime: string; endTime: string } | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');

  const controllerRef = useRef<AbortController | null>(null);
  const generationRef = useRef(0);
  // The page header's Refresh re-reads the logs (with a fresh time window); there is no second Refresh here.
  const { refreshKey } = useDetailRefresh();
  const [retryKey, setRetryKey] = useState(0);

  const loadPage = useCallback(async (
    exec: JobExecution,
    sev: JobLogSeverity,
    bounds: { startTime: string; endTime: string },
    pageToken?: string,
  ) => {
    const generation = ++generationRef.current;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;

    if (pageToken) {
      setLoadingMore(true);
    } else {
      setLoading(true);
      setLoadingMore(false);
      setEntries([]);
      setNextPageToken(null);
    }
    setError('');

    const params = new URLSearchParams({
      severity: sev,
      limit: String(DEFAULT_LIMIT),
      startTime: bounds.startTime,
      endTime: bounds.endTime,
    });
    if (pageToken) params.set('pageToken', pageToken);

    const url = `/api/jobs/${encodeURIComponent(detail.origin)}/${encodeURIComponent(detail.resourceId)}/executions/${encodeURIComponent(exec.name)}/logs?${params}`;
    try {
      const page = await jobFetchJson<JobLogPage>(url, { signal: controller.signal });
      if (controller.signal.aborted || generation !== generationRef.current) return;
      setEntries(prev => (pageToken ? [...prev, ...page.entries] : page.entries));
      setNextPageToken(page.nextPageToken ?? null);
    } catch (err) {
      if (!controller.signal.aborted && !isAbortError(err) && generation === generationRef.current) {
        setError(err instanceof Error ? err.message : 'Could not load execution logs.');
      }
    } finally {
      if (!controller.signal.aborted && generation === generationRef.current) {
        setLoading(false);
        setLoadingMore(false);
      }
    }
  }, [detail.origin, detail.resourceId]);

  useEffect(() => {
    if (!execution) {
      controllerRef.current?.abort();
      setEntries([]);
      setNextPageToken(null);
      setWindowBounds(null);
      setError('');
      setLoading(false);
      setLoadingMore(false);
      return;
    }
    const bounds = resolveWindow(execution);
    setWindowBounds(bounds);
    void loadPage(execution, severity, bounds);
    return () => {
      controllerRef.current?.abort();
    };
  }, [execution, severity, loadPage, refreshKey, retryKey]);

  if (!execution) {
    return (
      <Panel className="grid gap-2 p-5">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
          <ScrollText className="size-4 text-muted-foreground" aria-hidden="true" />
          Execution logs
        </h2>
        <DetailEmptyState title="No execution selected" cause="Select an execution above to inspect its Cloud Logging entries." />
      </Panel>
    );
  }

  return (
    <Panel className="grid gap-4 p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="grid gap-0.5">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <ScrollText className="size-4 text-muted-foreground" aria-hidden="true" />
            Logs for <span className="font-mono">{execution.name}</span>
          </h2>
          {windowBounds && (
            <p className="text-[11px] text-muted-foreground">
              Window: {windowBounds.startTime} → {windowBounds.endTime}
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {(['all', 'warnings', 'errors'] as const).map(level => (
            <Button
              key={level}
              type="button"
              size="xs"
              variant={severity === level ? 'default' : 'outline'}
              onClick={() => setSeverity(level)}
            >
              {level === 'all' ? 'All' : level === 'warnings' ? 'Warnings+' : 'Errors+'}
            </Button>
          ))}
        </div>
      </div>

      {error && entries.length > 0 && <InlineAlert tone="warning" title="Could not load more logs">{error}</InlineAlert>}

      {error && entries.length === 0 ? (
        <DetailErrorState title="Could not load logs" cause={error} onRetry={() => setRetryKey(current => current + 1)} retrying={loading} />
      ) : loading && entries.length === 0 ? (
        <DetailLoadingState>Loading execution logs…</DetailLoadingState>
      ) : entries.length === 0 ? (
        <DetailEmptyState title="No log entries" cause="Cloud Logging returned no entries for this execution and severity filter." />
      ) : (
        <ul className="grid max-h-96 gap-1.5 overflow-y-auto rounded-lg border border-border bg-muted/20 p-3 font-mono text-[11px]">
          {entries.map((entry, index) => (
            <li key={`${entry.timestamp}-${index}`} className="flex gap-2 break-all">
              <span className="shrink-0 text-muted-foreground">{entry.timestamp}</span>
              <span className="shrink-0 font-semibold text-foreground">{entry.severity}</span>
              <span className="whitespace-pre-wrap text-foreground">{entry.message}</span>
            </li>
          ))}
        </ul>
      )}

      {nextPageToken && windowBounds && (
        <div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={loadingMore}
            onClick={() => void loadPage(execution, severity, windowBounds, nextPageToken)}
          >
            {loadingMore && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
            Load more logs
          </Button>
        </div>
      )}
    </Panel>
  );
}
