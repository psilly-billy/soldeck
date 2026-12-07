/** Timestamp parsing and human-friendly formatting shared by every Soldeck surface. */

export type TimeInput = string | number | Date | null | undefined;

/**
 * Parses ISO timestamps and Postgres `timestamptz::text` values such as
 * `2026-11-26 13:33:19.430484+00`, which not every browser accepts natively.
 */
export function parseTimestamp(value: TimeInput): Date | null {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value === 'number') {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  let normalized = value.trim().replace(/^(\d{4}-\d{2}-\d{2}) /, '$1T');
  if (/T\d{2}:\d{2}/.test(normalized)) {
    // Trim microseconds and expand short UTC offsets (`+00`, `+0200`) to `+00:00`.
    normalized = normalized
      .replace(/(\.\d{3})\d+/, '$1')
      .replace(/([+-]\d{2})(\d{2})$/, '$1:$2')
      .replace(/(\d)([+-]\d{2})$/, '$1$2:00');
  }
  const date = new Date(normalized);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** `Just now`, `2m ago`, `3h ago`, `Yesterday`, `5d ago`, then a short calendar date. */
export function formatRelative(value: TimeInput, now: number = Date.now()): string {
  const date = parseTimestamp(value);
  if (!date) return '—';
  const seconds = Math.round((now - date.getTime()) / 1000);
  if (seconds < 0) {
    const ahead = -seconds;
    if (ahead < 45) return 'Just now';
    if (ahead < 3600) return `in ${Math.round(ahead / 60)}m`;
    if (ahead < 86400) return `in ${Math.round(ahead / 3600)}h`;
    return formatCalendarDate(date, now);
  }
  if (seconds < 45) return 'Just now';
  if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))}m ago`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)}h ago`;
  if (seconds < 172800) return 'Yesterday';
  if (seconds < 2592000) return `${Math.round(seconds / 86400)}d ago`;
  return formatCalendarDate(date, now);
}

function formatCalendarDate(date: Date, now: number): string {
  const sameYear = date.getFullYear() === new Date(now).getFullYear();
  return date.toLocaleDateString(undefined, sameYear
    ? { day: 'numeric', month: 'short' }
    : { day: 'numeric', month: 'short', year: 'numeric' });
}

/** Exact local timestamp for `title` tooltips, e.g. `26 Nov 2026, 15:33:19`. */
export function formatExact(value: TimeInput): string {
  const date = parseTimestamp(value);
  if (!date) return '';
  return date.toLocaleString(undefined, {
    day: 'numeric', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
}

/** Precise 24h clock for logs and timelines, e.g. `15:33:19`. */
export function formatClock(value: TimeInput): string {
  const date = parseTimestamp(value);
  if (!date) return '--:--:--';
  return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
}

/** Compact log stamp: clock only for today, `26 Nov 15:33:19` otherwise. */
export function formatLogStamp(value: TimeInput, now: number = Date.now()): string {
  const date = parseTimestamp(value);
  if (!date) return '--:--:--';
  const sameDay = date.toDateString() === new Date(now).toDateString();
  if (sameDay) return formatClock(date);
  return `${date.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })} ${formatClock(date)}`;
}

/** `8s`, `2m 05s`, `1h 03m`. */
export function formatDuration(milliseconds: number): string {
  const total = Math.max(0, Math.round(milliseconds / 1000));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}m ${String(total % 60).padStart(2, '0')}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}

/** Duration between two timestamps, or `null` when either is missing. */
export function durationBetween(start: TimeInput, end: TimeInput): number | null {
  const from = parseTimestamp(start);
  const to = parseTimestamp(end);
  return from && to ? Math.max(0, to.getTime() - from.getTime()) : null;
}

/** Deterministic, locale-free fallback used before the client clock is available. */
export function formatStable(value: TimeInput): string {
  const date = parseTimestamp(value);
  return date ? `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC` : '—';
}
