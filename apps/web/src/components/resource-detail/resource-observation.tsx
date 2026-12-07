'use client';

/**
 * Live observation of one resource, read straight from GCP: status, versions or backups,
 * database overview, and recent logs. Managed and External Resources share one shape; only the
 * observe endpoint differs. Moved from the former Inspector sheet so detail pages can use it.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { ScrollText } from 'lucide-react';
import { cn } from 'cn';
import type { ExternalResourceLogEntry, ExternalResourceObservation } from '@soldeck/core';
import { RelativeTime } from '@/components/relative-time';
import { errorMessage, fetchJson, isAbortError } from '@/lib/api';
import { parseTimestamp } from '@/lib/time';
import { FilterChips } from '@/components/workspace/live-activity';
import { RESOURCE_KINDS, type ResourceKind, type WorkspaceResource } from '@/components/workspace/model';
import { DetailEmptyState, DetailErrorState, DetailLoadingState } from './detail-states';

export const OBSERVATION_AUTO_REFRESH_MS = 10000;

/** The observe endpoints share one shape. */
export type Observation = Omit<ExternalResourceObservation, 'ownership'> & {
  ownership: 'managed' | 'external';
  serviceUrl?: string;
};

/** Observe endpoint of a Managed Resource (through its environment) or an External one. */
export function observeUrl(resource: Pick<WorkspaceResource, 'id' | 'origin'>, environmentId: string): string {
  return resource.origin === 'external'
    ? `/api/external-resources/${encodeURIComponent(resource.id)}/observe`
    : `/api/environments/${encodeURIComponent(environmentId)}/observe?resourceId=${encodeURIComponent(resource.id)}`;
}

export interface ObservationState {
  data: Observation | null;
  error: string;
  loading: boolean;
  load: () => Promise<void>;
  auto: boolean;
  setAuto: (auto: boolean) => void;
}

/**
 * Reads `url` while `enabled`, and re-reads it every 10 seconds while `autoRefreshing` and
 * auto-refresh is on. Auto-refresh only follows a successful read, so an error is never retried
 * in a loop. Each new read aborts the one before it.
 */
export function useObservation(url: string | null, {
  enabled = true, autoRefreshing = false, onData,
}: {
  enabled?: boolean;
  /** True while the visitor looks at something that should stay live, for example logs. */
  autoRefreshing?: boolean;
  onData?: (data: Observation) => void;
} = {}): ObservationState {
  const [data, setData] = useState<Observation | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(Boolean(url && enabled));
  const [auto, setAuto] = useState(true);
  const controller = useRef<AbortController | null>(null);
  const onDataRef = useRef(onData);
  useEffect(() => { onDataRef.current = onData; }, [onData]);

  const load = useCallback(async () => {
    if (!url) return;
    controller.current?.abort();
    const request = new AbortController();
    controller.current = request;
    setLoading(true);
    try {
      const next = await fetchJson<Observation>(url, { signal: request.signal });
      if (request.signal.aborted) return;
      setData(next);
      setError('');
      onDataRef.current?.(next);
    } catch (failure) {
      if (request.signal.aborted || isAbortError(failure)) return;
      setError(errorMessage(failure, 'Could not read this resource from GCP. Try again.'));
    } finally {
      if (controller.current === request) setLoading(false);
    }
  }, [url]);

  useEffect(() => {
    if (!enabled || !url) return;
    void load();
    return () => controller.current?.abort();
  }, [enabled, load, url]);

  const hasData = data !== null;
  useEffect(() => {
    if (!auto || !enabled || !autoRefreshing || !hasData || loading || error) return;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, OBSERVATION_AUTO_REFRESH_MS);
    return () => clearInterval(timer);
  }, [auto, autoRefreshing, enabled, error, hasData, load, loading]);

  return { data, error, loading, load, auto, setAuto };
}

/**
 * When GCP was last read. Refresh and Auto-refresh live in the page header (one of each per
 * page), so a tab only says how fresh its data is.
 */
export function ObservationObservedAt({ observation }: { observation: ObservationState }) {
  const { data, loading } = observation;
  return (
    <p className="text-xs text-muted-foreground">
      {data
        ? <RelativeTime value={data.observedAt} prefix="Observed" />
        : loading ? 'Reading from GCP…' : 'Not observed'}
    </p>
  );
}

/* ------------------------------------------------------------------ */
/* Logs                                                                */
/* ------------------------------------------------------------------ */

type SeverityLevel = 'debug' | 'info' | 'warning' | 'error';
type LogFilter = 'all' | 'warnings' | 'errors';

const SEVERITY: Record<SeverityLevel, { label: string; badge: string; row: string }> = {
  debug: { label: 'DEBUG', badge: 'border-transparent bg-muted/70 text-muted-foreground/80', row: '' },
  info: { label: 'INFO', badge: 'border-border bg-muted text-foreground/70', row: '' },
  warning: { label: 'WARN', badge: 'border-warning/30 bg-warning/10 text-warning', row: 'bg-warning/[0.04]' },
  error: { label: 'ERROR', badge: 'border-destructive/25 bg-destructive/10 text-destructive', row: 'bg-destructive/[0.05]' },
};

/** Maps Cloud Logging severities, including ones outside the typed four, onto a level. */
function severityLevel(severity: string): SeverityLevel {
  const key = severity.trim().toUpperCase();
  if (key === 'ERROR' || key === 'CRITICAL' || key === 'ALERT' || key === 'EMERGENCY') return 'error';
  if (key === 'WARNING' || key === 'WARN') return 'warning';
  if (key === 'DEBUG') return 'debug';
  return 'info';
}

export function LogViewer({ logs, kind }: { logs: readonly ExternalResourceLogEntry[]; kind: ResourceKind }) {
  const [filter, setFilter] = useState<LogFilter>('all');

  const entries = logs
    .map((entry, index) => ({ entry, index, level: severityLevel(entry.severity), at: parseTimestamp(entry.timestamp)?.getTime() ?? 0 }))
    .sort((a, b) => b.at - a.at || a.index - b.index);
  const errors = entries.filter(item => item.level === 'error');
  const warningsAndErrors = entries.filter(item => item.level === 'error' || item.level === 'warning');
  const shown = filter === 'errors' ? errors : filter === 'warnings' ? warningsAndErrors : entries;

  if (entries.length === 0) {
    return (
      <DetailEmptyState
        icon={<ScrollText size={18} aria-hidden="true" />}
        title="No logs returned"
        cause={`GCP returned no recent log entries for this ${RESOURCE_KINDS[kind].label}. New entries appear here on the next refresh.`}
      />
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <FilterChips<LogFilter>
          label="Filter logs by severity"
          value={filter}
          onChange={setFilter}
          options={[
            { value: 'all', label: 'All', count: entries.length },
            { value: 'warnings', label: 'Warnings and errors', count: warningsAndErrors.length },
            { value: 'errors', label: 'Errors', count: errors.length },
          ]}
        />
        <p className="text-xs text-muted-foreground">Newest first</p>
      </div>

      {shown.length === 0 ? (
        <p className="rounded-xl border border-dashed border-border px-3 py-6 text-center text-[13px] text-muted-foreground">
          No entries match this filter.
        </p>
      ) : (
        <ol
          tabIndex={0}
          aria-label="Log entries"
          className="max-h-[32rem] min-h-40 divide-y divide-border/70 overflow-y-auto rounded-xl border border-border bg-card focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          {shown.map(({ entry, index, level }) => (
            <li
              key={`${entry.timestamp}/${index}`}
              className={cn(
                'grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-2.5 gap-y-1 px-3 py-1.5 sm:grid-cols-[auto_auto_minmax(0,1fr)]',
                SEVERITY[level].row,
              )}
            >
              <RelativeTime value={entry.timestamp} mode="stamp" className="text-[11px] leading-5 text-muted-foreground" />
              <span
                className={cn(
                  'inline-flex h-[18px] w-11 items-center justify-center justify-self-start rounded-md border font-mono text-[10px] font-semibold leading-none tracking-wide',
                  SEVERITY[level].badge,
                )}
              >
                {SEVERITY[level].label}
              </span>
              <p className="col-span-2 min-w-0 whitespace-pre-wrap break-words font-mono text-[12px] leading-5 text-foreground sm:col-span-1">
                {entry.message}
              </p>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

/** Logs section of a Logs & Metrics tab, with loading and error states. */
export function ObservationLogs({ observation, kind, title = 'Live logs' }: {
  observation: ObservationState;
  kind: ResourceKind;
  title?: string;
}) {
  const { data, error, loading, load } = observation;
  return (
    <section className="grid gap-3" aria-label={title}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold tracking-tight text-foreground">{title}</h2>
      </div>
      {data?.logsUnavailableReason && (
        <p className="text-xs text-muted-foreground">{data.logsUnavailableReason}</p>
      )}
      {!data ? (
        error ? (
          <DetailErrorState title="Could not read logs from GCP" cause={error} onRetry={() => void load()} retrying={loading} />
        ) : (
          <DetailLoadingState>Reading logs from GCP…</DetailLoadingState>
        )
      ) : (
        <LogViewer logs={data.logs} kind={kind} />
      )}
    </section>
  );
}
