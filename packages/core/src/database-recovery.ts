import type { DatabaseRecoveryWindow } from './database-admin';
import { InvalidOperationError } from './operations';

function timestampNanoseconds(value: unknown): bigint {
  const match = typeof value === 'string' &&
    /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?Z$/.exec(value);
  if (!match || match[0] !== value || match[1].startsWith('0000-')) {
    throw new InvalidOperationError('Enter a UTC RFC3339 recovery time ending in Z.');
  }
  const wholeSeconds = Date.parse(match[1] + 'Z');
  if (!Number.isFinite(wholeSeconds) || new Date(wholeSeconds).toISOString().slice(0, 19) !== match[1]) {
    throw new InvalidOperationError('Enter a valid calendar date and UTC recovery time.');
  }
  return BigInt(wholeSeconds) * 1000000n + BigInt((match[2] ?? '').padEnd(9, '0'));
}

export function parseDatabasePointInTime(value: unknown, now = new Date()): string | undefined {
  if (value === undefined) return undefined;
  if (timestampNanoseconds(value) > BigInt(now.getTime()) * 1000000n) {
    throw new InvalidOperationError('The recovery time cannot be in the future.');
  }
  return value as string;
}

export function assertDatabaseRecoveryWindow(pointInTime: string, window: DatabaseRecoveryWindow, now = new Date()): void {
  parseDatabasePointInTime(pointInTime, now);
  if (!window.enabled) throw new InvalidOperationError('Point-in-time recovery is disabled on the source Database.');
  if (window.boundsSource === 'unknown') return;
  const requested = timestampNanoseconds(pointInTime);
  if ((window.earliestRecoveryTime !== null && requested < timestampNanoseconds(window.earliestRecoveryTime)) ||
      (window.latestRecoveryTime !== null && requested > timestampNanoseconds(window.latestRecoveryTime))) {
    throw new InvalidOperationError('The requested time is outside the Cloud SQL recovery window.');
  }
}
