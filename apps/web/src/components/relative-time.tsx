'use client';

import { useSyncExternalStore } from 'react';
import { cn } from 'cn';
import {
  formatClock, formatDuration, formatExact, formatLogStamp, formatRelative, formatStable, parseTimestamp,
  type TimeInput,
} from '@/lib/time';

/* One shared 1s ticker drives every relative timestamp and elapsed timer on the page. */
let currentTime = 0;
const listeners = new Set<() => void>();
let ticker: ReturnType<typeof setInterval> | undefined;

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (!ticker) {
    currentTime = Date.now();
    ticker = setInterval(() => {
      currentTime = Date.now();
      listeners.forEach(notify => notify());
    }, 1000);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && ticker) {
      clearInterval(ticker);
      ticker = undefined;
    }
  };
}

function readClock() {
  if (!currentTime) currentTime = Date.now();
  return currentTime;
}

/**
 * Current time, re-rendering at most once per `stepMs`. Returns 0 during server
 * rendering and hydration so markup stays deterministic.
 */
export function useNow(stepMs = 1000): number {
  return useSyncExternalStore(
    subscribe,
    () => Math.floor(readClock() / stepMs) * stepMs,
    () => 0,
  );
}

/**
 * Relative time (`Just now`, `2m ago`, `3h ago`) with the exact local timestamp on hover.
 * `mode="clock"` and `mode="stamp"` render precise monospace times for logs and timelines.
 */
export function RelativeTime({ value, mode = 'relative', prefix, className }: {
  value: TimeInput;
  mode?: 'relative' | 'clock' | 'stamp';
  prefix?: string;
  className?: string;
}) {
  const now = useNow(mode === 'relative' ? 15000 : 60000);
  const date = parseTimestamp(value);
  if (!date) return <span className={className}>—</span>;
  const text = !now
    ? formatStable(date)
    : mode === 'clock' ? formatClock(date)
      : mode === 'stamp' ? formatLogStamp(date, now)
        : formatRelative(date, now);
  return (
    <time
      dateTime={date.toISOString()}
      title={now ? formatExact(date) : undefined}
      suppressHydrationWarning
      className={cn(mode === 'relative' ? 'font-sans' : 'font-mono', 'whitespace-nowrap tabular-nums', className)}
    >
      {prefix ? `${prefix} ${text}` : text}
    </time>
  );
}

/** Live elapsed duration since `since`; freezes at `until` once the work has finished. */
export function ElapsedTime({ since, until, className }: {
  since: TimeInput;
  until?: TimeInput;
  className?: string;
}) {
  const now = useNow(1000);
  const start = parseTimestamp(since);
  const end = parseTimestamp(until);
  if (!start) return null;
  const finish = end ? end.getTime() : now;
  if (!finish) return <span className={cn('font-mono tabular-nums', className)} suppressHydrationWarning>—</span>;
  return (
    <span
      className={cn('whitespace-nowrap font-mono tabular-nums', className)}
      title={`Started ${formatExact(start)}${end ? ` · finished ${formatExact(end)}` : ''}`}
      suppressHydrationWarning
    >
      {formatDuration(finish - start.getTime())}
    </span>
  );
}
