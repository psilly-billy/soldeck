'use client';

import { Tag } from 'lucide-react';
import { cn } from 'cn';
import type { ObservedServiceTrafficAllocation } from '@soldeck/core';

export function TrafficAllocationList({
  title,
  allocations,
  emptyCopy,
  serving = false,
  latestReadyRevision,
}: {
  title: string;
  allocations: readonly ObservedServiceTrafficAllocation[];
  emptyCopy: string;
  serving?: boolean;
  latestReadyRevision?: string;
}) {
  const groups = new Map<string, { label: string; percent: number; latest: boolean; tags: Map<string, string | undefined> }>();
  for (const [index, entry] of allocations.entries()) {
    if (entry.percent === 0 && !entry.tag) continue;
    const revision = entry.revision ?? (entry.type === 'latest' && serving ? latestReadyRevision : undefined);
    const label = revision ?? (entry.type === 'latest' ? 'Latest ready revision' : 'Unresolved target');
    const key = serving ? revision ?? entry.type : String(index);
    const target = groups.get(key) ?? { label, percent: 0, latest: false, tags: new Map() };
    target.percent += entry.percent;
    target.latest ||= entry.type === 'latest';
    if (entry.tag) target.tags.set(entry.tag, entry.uri);
    groups.set(key, target);
  }
  const sorted = [...groups].sort(([, a], [, b]) => b.percent - a.percent);
  return (
    <div className="grid gap-2">
      <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{title}</p>
      {sorted.length === 0 ? (
        <p className="text-[13px] text-muted-foreground">{emptyCopy}</p>
      ) : (
        <ul className="grid gap-2.5">
          {sorted.map(([key, entry], index) => {
            const percent = Math.min(100, Math.max(0, entry.percent));
            return (
              <li key={key} className="grid gap-1">
                <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span className="min-w-0 break-all font-mono text-xs text-foreground">{entry.label}</span>
                    {entry.latest && (
                      <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">LATEST</span>
                    )}
                    {[...entry.tags].map(([tag, uri]) => (
                      <span key={tag} className="inline-flex items-center gap-1 rounded border border-border bg-muted/60 px-1.5 py-0.5 font-mono text-[10px] text-foreground/85">
                        <Tag size={10} aria-hidden="true" />
                        {uri
                          ? <a href={uri} target="_blank" rel="noreferrer" title={uri} className="text-primary hover:underline">{tag}</a>
                          : tag}
                      </span>
                    ))}
                  </div>
                  <span className="shrink-0 font-mono text-xs font-medium tabular-nums text-foreground">{percent}%</span>
                </div>
                <div
                  role="meter"
                  aria-label={`${title} to ${entry.label}`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={percent}
                  className="h-1.5 overflow-hidden rounded-full bg-muted"
                >
                  <div
                    className={cn('h-full rounded-full transition-[width] duration-300', index === 0 && percent > 0 ? 'bg-primary' : 'bg-primary/50')}
                    style={{ width: `${percent}%` }}
                  />
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
