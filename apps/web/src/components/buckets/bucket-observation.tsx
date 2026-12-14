'use client';

import { softDeleteRetentionSeconds, type BucketObservation } from '@soldeck/core';
import { locationTypeLabel, publicAccessPreventionLabel, storageClassLabel } from '@/lib/bucket-labels';
import { RelativeTime } from '@/components/relative-time';
import { Sensitive } from '@/components/sensitive';
import { DetailErrorState, DetailLoadingState } from '@/components/resource-detail/detail-states';
import { InlineAlert, Panel, StatusPill } from '@/components/workspace/primitives';
import { retentionText } from './bucket-recovery';

export function formatSampledBytes(raw: string): string {
  try {
    const bytes = BigInt(raw);
    if (bytes < 1024n) return `${bytes.toString()} B`;
    const units = ['KiB', 'MiB', 'GiB', 'TiB'];
    let value = Number(bytes);
    let unit = 'B';
    for (const next of units) {
      value /= 1024;
      unit = next;
      if (value < 1024) break;
    }
    return `${value.toFixed(value >= 100 ? 0 : 1)} ${unit}`;
  } catch {
    return `${raw} B`;
  }
}

/** A retention period as people say it ("30 days", "about 8 days and 2 hours"), like the soft-delete retention above it. */
function formatSeconds(seconds: string): string {
  const num = Number(seconds);
  if (!Number.isFinite(num) || num <= 0) return `${seconds} seconds`;
  return retentionText(num);
}

export function BucketObservationPanel({
  observation,
  loading,
  error,
  onRetry,
}: {
  observation: BucketObservation | null;
  loading: boolean;
  error: string;
  /** Re-reads the bucket after a failed read. */
  onRetry?: () => void;
}) {
  if (error && !observation) {
    return (
      <DetailErrorState
        title="Could not observe bucket in GCP"
        cause={error}
        onRetry={onRetry}
        retrying={loading}
      />
    );
  }

  if (loading && !observation) {
    return <DetailLoadingState>Reading the bucket and its first files from GCP…</DetailLoadingState>;
  }

  if (!observation) return null;

  const { objects, retentionPolicy, softDeletePolicy, uniformBucketLevelAccess, autoclass, lifecycle } = observation;
  const labelEntries = Object.entries(observation.labels);

  const objectStatusPill =
    objects.status === 'unavailable'
      ? { tone: 'warning' as const, label: 'Listing unavailable' }
      : objects.status === 'sampled' || objects.truncated
        ? { tone: 'progress' as const, label: 'First 100 only' }
        : objects.hasObjects === false
          ? { tone: 'success' as const, label: 'Empty when checked' }
          : { tone: 'neutral' as const, label: 'All files counted' };

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Panel className="grid gap-4 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-foreground">Bucket configuration</h2>
          <span className="text-[11px] text-muted-foreground">
            Observed <RelativeTime value={observation.observedAt} />
          </span>
        </div>

        {error && (
          <InlineAlert tone="warning" title="Latest refresh failed">
            {error} Showing the previous observation.
          </InlineAlert>
        )}

        <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-xs">
          <div>
            <dt className="text-muted-foreground">Location</dt>
            <dd className="mt-0.5 font-mono text-foreground">
              {observation.location}
              {locationTypeLabel(observation.locationType) ? ` (${locationTypeLabel(observation.locationType)})` : ''}
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Storage class</dt>
            <dd className="mt-0.5 text-foreground">{storageClassLabel(observation.storageClass)}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Uniform access</dt>
            <dd className="mt-0.5 text-foreground">
              {uniformBucketLevelAccess
                ? uniformBucketLevelAccess.enabled ? 'Enabled' : 'Fine-grained ACLs'
                : 'Unknown'}
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Public access prevention</dt>
            <dd className="mt-0.5 text-foreground">{publicAccessPreventionLabel(observation.publicAccessPrevention)}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">File versioning</dt>
            <dd className="mt-0.5 text-foreground">{observation.versioning.enabled ? 'Enabled' : 'Disabled'}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Soft-delete retention</dt>
            <dd className="mt-0.5 text-foreground">
              {/* Google answers 0 seconds for a bucket whose soft delete is off. */}
              {softDeleteRetentionSeconds(softDeletePolicy) > 0 ? retentionText(softDeleteRetentionSeconds(softDeletePolicy)) : 'Disabled'}
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Retention policy</dt>
            <dd className="mt-0.5 flex flex-wrap items-center gap-1.5 text-foreground">
              {retentionPolicy ? (
                <>
                  <span>{formatSeconds(retentionPolicy.retentionPeriod)}</span>
                  {retentionPolicy.isLocked && <StatusPill tone="danger">Locked</StatusPill>}
                </>
              ) : (
                'None'
              )}
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground">Autoclass</dt>
            <dd className="mt-0.5 text-foreground">
              {autoclass?.enabled
                ? `Enabled${autoclass.terminalStorageClass ? ` (${autoclass.terminalStorageClass})` : ''}`
                : 'Disabled'}
            </dd>
          </div>
        </dl>

        {lifecycle.ruleCount > 0 && (
          <div className="grid gap-1.5 border-t border-border pt-3 text-xs">
            <h3 className="font-medium text-foreground">Lifecycle rules ({lifecycle.ruleCount})</h3>
            <ul className="grid gap-1 text-muted-foreground">
              {lifecycle.rules.map((rule, index) => (
                <li key={index} className="font-mono text-[11px]">{rule.summary}</li>
              ))}
            </ul>
          </div>
        )}

        <details className="border-t border-border pt-3 text-xs text-muted-foreground">
          <summary className="cursor-pointer select-none">Technical details</summary>
          <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-2">
            <div>
              <dt>Metadata version (metageneration)</dt>
              <dd className="mt-0.5 font-mono text-foreground">{observation.metageneration}</dd>
            </div>
            <div>
              <dt>Project number</dt>
              <dd className="mt-0.5 font-mono text-foreground">
                <Sensitive value={observation.identity.projectNumber} what="project number" />
              </dd>
            </div>
            <div>
              <dt>Files sampled</dt>
              <dd className="mt-0.5 font-mono text-foreground">{objects.status} · {objects.sampledObjectCount}{objects.truncated ? '+' : ''}</dd>
            </div>
          </dl>
        </details>

        {labelEntries.length > 0 && (
          <div className="grid gap-1.5 border-t border-border pt-3 text-xs">
            <h3 className="font-medium text-foreground">Labels</h3>
            <div className="flex flex-wrap gap-1.5">
              {labelEntries.map(([key, value]) => (
                <span key={key} className="rounded-md border border-border bg-muted/40 px-2 py-0.5 font-mono text-[11px] text-foreground">
                  {key}={value}
                </span>
              ))}
            </div>
          </div>
        )}
      </Panel>

      <Panel className="grid content-start gap-4 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-foreground">Files in this bucket</h2>
          <StatusPill tone={objectStatusPill.tone}>{objectStatusPill.label}</StatusPill>
        </div>

        {objects.status === 'unavailable' ? (
          <InlineAlert tone="warning" title="Files could not be listed">
            Soldeck read the bucket&apos;s settings but could not list its files. Do not assume this bucket is empty.
            {objects.errorCode && <span className="block font-mono text-[11px]">Code: {objects.errorCode}</span>}
          </InlineAlert>
        ) : (
          <>
            <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-xs">
              <div>
                <dt className="text-muted-foreground">Files counted (with older versions)</dt>
                <dd className="mt-0.5 font-mono text-sm font-semibold text-foreground">
                  {objects.sampledObjectCount}
                  {objects.truncated ? '+' : ''}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Size of counted files</dt>
                <dd className="mt-0.5 font-mono text-sm font-semibold text-foreground">
                  {formatSampledBytes(objects.sampledBytes)}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Has files</dt>
                <dd className="mt-0.5 text-foreground">
                  {objects.hasObjects === true
                    ? 'Yes'
                    : objects.hasObjects === false
                      ? 'No (empty when checked)'
                      : 'Unknown'}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Older file versions</dt>
                <dd className="mt-0.5 text-foreground">
                  {objects.hasNoncurrentVersions === true
                    ? 'Yes'
                    : objects.hasNoncurrentVersions === false
                      ? 'None'
                      : 'Unknown (only the first 100 were counted)'}
                </dd>
              </div>
            </dl>

            <p className="text-xs leading-relaxed text-muted-foreground">
              {objects.truncated
                ? 'Soldeck counts only the first 100 files and older versions, so this is not the bucket total. Files in soft delete are not counted.'
                : 'Counts every file and older version when Soldeck checked. Files in soft delete are not counted.'}
            </p>
          </>
        )}
      </Panel>
    </div>
  );
}
