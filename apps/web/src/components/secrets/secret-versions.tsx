'use client';

import type { ExternalResourceRevisionOrExecution } from '@soldeck/core';
import { RotateCw } from 'lucide-react';
import { RelativeTime } from '@/components/relative-time';
import { Sensitive } from '@/components/sensitive';
import { GatedButton } from '@/components/ui/gated-button';
import { DetailEmptyState } from '@/components/resource-detail/detail-states';
import { StatusBadge } from '@/components/workspace/primitives';
import { statusFromExternalResource } from '@/components/workspace/resource-status';

/** Secret Manager versions of one Secret, newest first as GCP returns them. Values are never shown. */
export function SecretVersionList({ versions, setValue }: {
  versions: readonly ExternalResourceRevisionOrExecution[];
  /** The page's "Set value" action, shown in the empty state. `reason` disables it with an explanation. */
  setValue?: { onSelect: () => void; reason: string | null };
}) {
  return (
    <section className="grid gap-2" aria-label="Versions">
      <h2 className="flex items-center gap-2 text-sm font-semibold tracking-tight text-foreground">
        Versions
        <span className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-[11px] font-medium leading-none tabular-nums text-muted-foreground">
          {versions.length}
        </span>
      </h2>
      {versions.length === 0 ? (
        <DetailEmptyState
          title="This Secret has no versions yet"
          cause="Set a value to create the first version."
          action={setValue && (
            <GatedButton type="button" size="sm" variant="outline" reason={setValue.reason} onClick={setValue.onSelect}>
              <RotateCw className="size-3.5" aria-hidden="true" />
              Set value
            </GatedButton>
          )}
        />
      ) : (
        <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
          {versions.map(version => (
            <li key={version.id} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2.5">
              <div className="min-w-0 flex-1 basis-48">
                <p className="break-all font-mono text-[12.5px] font-medium leading-5 text-foreground">
                  {version.label.includes('projects/')
                    ? <Sensitive value={version.label} what="secret version path" className="break-all" />
                    : version.label}
                </p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  <RelativeTime value={version.createdAt} prefix="Created" />
                </p>
              </div>
              <StatusBadge status={statusFromExternalResource({ resourceType: 'secret', status: version.status })} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
