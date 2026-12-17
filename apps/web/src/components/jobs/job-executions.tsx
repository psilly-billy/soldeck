'use client';

import { ArrowUpRight, LoaderCircle, ScrollText, Square } from 'lucide-react';
import type { JobDetail, JobExecution, JobExecutionStatus } from '@soldeck/core';
import { RelativeTime } from '@/components/relative-time';
import { DetailEmptyState, DetailErrorState, DetailLoadingState } from '@/components/resource-detail/detail-states';
import { Button } from '@/components/ui/button';
import { GatedButton } from '@/components/ui/gated-button';
import { InlineAlert, Panel, StatusPill } from '@/components/workspace/primitives';
import type { Tone } from '@/components/workspace/model';
import { useConsoleHref } from '@/components/google-account';

/**
 * An execution is one run of the Job, so its row uses the activity outcome words (Succeeded, Running,
 * Failed, Cancelled). The Job's own status in the header maps the latest run through `lib/status.ts`.
 */
const EXEC_OUTCOME: Record<JobExecutionStatus, { tone: Tone; label: string }> = {
  succeeded: { tone: 'success', label: 'Succeeded' },
  running: { tone: 'progress', label: 'Running' },
  failed: { tone: 'danger', label: 'Failed' },
  cancelled: { tone: 'warning', label: 'Cancelled' },
  unknown: { tone: 'neutral', label: 'Unknown' },
};

function formatDuration(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds)) return '—';
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const mins = Math.floor(seconds / 60);
  const secs = Math.round(seconds % 60);
  return `${mins}m ${secs}s`;
}

export function JobExecutionsPanel({
  detail,
  executions,
  loading,
  loadingMore,
  hasMore,
  error,
  selectedName,
  onSelect,
  onLoadMore,
  onRequestCancel,
  onRetry,
}: {
  detail: JobDetail;
  executions: JobExecution[];
  loading: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  error: string;
  selectedName: string | null;
  onSelect: (execution: JobExecution) => void;
  onLoadMore: () => void;
  onRequestCancel: (execution: JobExecution) => void;
  /** Re-reads the execution history after a failed read. */
  onRetry?: () => void;
}) {
  const consoleHref = useConsoleHref();
  const cancelReason = detail.capability.canCancel
    ? null
    : (detail.capability.reason ?? 'You cannot cancel executions of this Job.');
  return (
    <Panel className="grid gap-4 p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-foreground">Execution history</h2>
        <span className="text-xs text-muted-foreground">{executions.length} loaded</span>
      </div>

      {error && executions.length > 0 && (
        <InlineAlert tone="warning" title="Could not refresh executions">{error}</InlineAlert>
      )}

      {error && executions.length === 0 ? (
        <DetailErrorState title="Could not load executions" cause={error} onRetry={onRetry} retrying={loading} />
      ) : loading && executions.length === 0 ? (
        <DetailLoadingState>Loading executions…</DetailLoadingState>
      ) : executions.length === 0 ? (
        <DetailEmptyState title="No executions yet" cause="This Cloud Run Job has not run yet. Run job starts one." />
      ) : (
        <div className="overflow-x-auto rounded-lg border border-border">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-border bg-muted/30 text-muted-foreground">
                <th className="px-3 py-2 font-medium">Execution</th>
                <th className="px-3 py-2 font-medium">Status</th>
                <th className="px-3 py-2 font-medium">Tasks</th>
                <th className="px-3 py-2 font-medium">Duration</th>
                <th className="px-3 py-2 font-medium">Started</th>
                <th className="px-3 py-2 text-right font-medium">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {executions.map(exec => {
                // Only a running execution can be cancelled; when something else blocks it, say why.
                const selected = exec.name === selectedName;
                const cancelable = detail.capability.canCancel && exec.status === 'running' && Boolean(exec.uid);
                return (
                  <tr key={exec.name} className={selected ? 'bg-muted/40' : 'hover:bg-muted/20'}>
                    <td className="px-3 py-2 font-mono text-foreground">{exec.name}</td>
                    <td className="px-3 py-2">
                      <StatusPill tone={EXEC_OUTCOME[exec.status].tone}>{EXEC_OUTCOME[exec.status].label}</StatusPill>
                    </td>
                    <td className="px-3 py-2 font-mono text-muted-foreground">
                      {exec.succeededCount ?? 0}/{exec.taskCount ?? '—'} ok
                      {(exec.failedCount ?? 0) > 0 ? ` · ${exec.failedCount} failed` : ''}
                      {(exec.runningCount ?? 0) > 0 ? ` · ${exec.runningCount} running` : ''}
                    </td>
                    <td className="px-3 py-2 font-mono text-muted-foreground">{formatDuration(exec.durationSeconds)}</td>
                    <td className="px-3 py-2 text-muted-foreground">
                      {exec.startTime ?? exec.createTime
                        ? <RelativeTime value={(exec.startTime ?? exec.createTime)!} />
                        : '—'}
                    </td>
                    <td className="px-3 py-2 text-right">
                      <div className="inline-flex items-center gap-1.5">
                        <Button
                          type="button"
                          size="xs"
                          variant={selected ? 'default' : 'outline'}
                          onClick={() => onSelect(exec)}
                        >
                          <ScrollText className="size-3" aria-hidden="true" />
                          Logs
                        </Button>
                        <GatedButton
                          type="button"
                          size="xs"
                          variant="outline"
                          reason={exec.status === 'running' ? cancelReason : null}
                          disabled={!cancelable}
                          aria-label={`Cancel ${exec.name}`}
                          onClick={() => onRequestCancel(exec)}
                        >
                          <Square className="size-3" aria-hidden="true" />
                          Cancel
                        </GatedButton>
                        <a
                          href={consoleHref(exec.consoleUrl)}
                          target="_blank"
                          rel="noreferrer"
                          aria-label={`Open ${exec.name} in GCP Console`}
                          className="inline-flex h-6 items-center rounded-md border border-border bg-card px-1.5 text-muted-foreground hover:text-foreground"
                        >
                          <ArrowUpRight className="size-3" aria-hidden="true" />
                        </a>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {hasMore && (
        <div>
          <Button type="button" size="sm" variant="outline" disabled={loadingMore} onClick={onLoadMore}>
            {loadingMore && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
            Load more executions
          </Button>
        </div>
      )}
    </Panel>
  );
}
