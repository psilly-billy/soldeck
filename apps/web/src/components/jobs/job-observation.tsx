'use client';

import type { JobObservation } from '@soldeck/core';
import { RelativeTime } from '@/components/relative-time';
import { SensitiveServiceAccount, useSensitivePreferences } from '@/components/sensitive';
import { DetailErrorState, DetailLoadingState } from '@/components/resource-detail/detail-states';
import { InlineAlert, Panel, StatusPill } from '@/components/workspace/primitives';
import { upstreamImageOf } from '@/lib/image-reference';

export function JobObservationPanel({
  observation,
  loading,
  error,
  onRetry,
}: {
  observation: JobObservation | null;
  loading: boolean;
  error: string;
  /** Re-reads the Job after a failed read. */
  onRetry?: () => void;
}) {
  const { hideSensitive } = useSensitivePreferences();
  if (error && !observation) {
    return <DetailErrorState title="Could not observe job in GCP" cause={error} onRetry={onRetry} retrying={loading} />;
  }

  if (loading && !observation) {
    return <DetailLoadingState>Reading live Cloud Run Job configuration from GCP…</DetailLoadingState>;
  }

  if (!observation) return null;

  return (
    <Panel className="grid gap-4 p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold text-foreground">Live job configuration</h2>
        <span className="text-[11px] text-muted-foreground">
          Observed <RelativeTime value={observation.observedAt} />
        </span>
      </div>

      {error && (
        <InlineAlert tone="warning" title="Latest refresh failed">
          {error} Showing previous configuration.
        </InlineAlert>
      )}

      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-xs sm:grid-cols-5">
        <div>
          <dt className="text-muted-foreground">Task count</dt>
          <dd className="mt-0.5 font-mono text-foreground">{observation.taskCount ?? 'Default'}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Parallelism</dt>
          <dd className="mt-0.5 font-mono text-foreground">{observation.parallelism ?? 'Default'}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Max retries</dt>
          <dd className="mt-0.5 font-mono text-foreground">{observation.maxRetries ?? 'Default'}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Timeout</dt>
          <dd className="mt-0.5 font-mono text-foreground">
            {observation.timeoutSeconds !== undefined ? `${observation.timeoutSeconds}s` : 'Default'}
          </dd>
        </div>
        <div className="col-span-2 sm:col-span-1">
          <dt className="text-muted-foreground">Service account</dt>
          <dd
            className="mt-0.5 truncate font-mono text-foreground"
            title={observation.serviceAccount ? (hideSensitive ? undefined : observation.serviceAccount) : 'Default'}
          >
            {observation.serviceAccount ? <SensitiveServiceAccount email={observation.serviceAccount} /> : 'Default'}
          </dd>
        </div>
      </dl>

      <div className="grid gap-3 border-t border-border pt-3">
        <h3 className="text-xs font-semibold text-foreground">Containers ({observation.containers.length})</h3>
        <ul className="grid gap-2.5">
          {observation.containers.map(container => (
            <li key={container.name} className="grid gap-2 rounded-lg border border-border bg-muted/20 p-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono font-semibold text-foreground">{container.name}</span>
                {container.image && (
                  <span className="break-all font-mono text-[11px] text-muted-foreground">{upstreamImageOf(container.image)}</span>
                )}
              </div>
              {container.env.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {container.env.map(item => (
                    <span
                      key={item.name}
                      className="inline-flex items-center gap-1 rounded-md border border-border bg-card px-2 py-0.5 font-mono text-[11px]"
                    >
                      <span className="text-foreground">{item.name}</span>
                      <span className="text-muted-foreground">
                        {item.source === 'secret' ? `secret:${item.secret}@${item.version}` : 'literal'}
                      </span>
                    </span>
                  ))}
                </div>
              )}
            </li>
          ))}
        </ul>
      </div>

      {observation.secretVolumes.length > 0 && (
        <div className="grid gap-2 border-t border-border pt-3 text-xs">
          <h3 className="font-semibold text-foreground">Secret volumes</h3>
          <ul className="grid gap-1 text-muted-foreground">
            {observation.secretVolumes.map(vol => (
              <li key={vol.name} className="font-mono text-[11px]">
                {vol.name} → secret:{vol.secret} ({vol.items.map(i => `${i.path}@${i.version}`).join(', ')})
              </li>
            ))}
          </ul>
        </div>
      )}

      {observation.conditions.length > 0 && (
        <div className="flex flex-wrap gap-2 border-t border-border pt-3">
          {observation.conditions.map((cond, idx) => (
            <StatusPill
              key={`${cond.type}-${idx}`}
              tone={cond.state === 'CONDITION_SUCCEEDED' ? 'success' : cond.state === 'CONDITION_FAILED' ? 'danger' : 'neutral'}
            >
              {cond.type}: {cond.reason ?? cond.state ?? 'Unknown'}
            </StatusPill>
          ))}
        </div>
      )}
    </Panel>
  );
}
