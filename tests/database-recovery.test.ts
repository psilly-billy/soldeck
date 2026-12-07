import { expect, test } from 'vitest';
import type { DatabaseRecoveryWindow } from '../packages/core/src/database-admin';
import { parseDatabasePointInTime, assertDatabaseRecoveryWindow } from '../packages/core/src/database-recovery';
import { InvalidOperationError } from '../packages/core/src/operations';

const now = new Date('2026-01-01T00:00:00.000Z');
const time = '2024-02-29T12:00:00.123456789Z';
const window: DatabaseRecoveryWindow = {
  enabled: true, transactionLogRetentionDays: 1, boundsSource: 'provider',
  earliestRecoveryTime: time, latestRecoveryTime: time,
};

test.each([
  null, '', 123, '2024-02-29T12:00:00', '2024-02-29T12:00:00+00:00', '2024-02-29T12:00:00z',
  '2024-02-30T12:00:00Z', '2025-02-29T12:00:00Z', '1900-02-29T00:00:00Z', '2024-13-01T00:00:00Z',
  '2024-01-01T24:00:00Z', '2024-01-01T12:60:00Z', '2024-01-01T12:00:60Z',
  '2024-01-01T12:00:00.1234567890Z', '2026-01-01T00:00:00.000000001Z',
])('rejects invalid recovery time %j', value => {
  expect(() => parseDatabasePointInTime(value, now)).toThrow(InvalidOperationError);
});

test('preserves nanoseconds and accepts only undefined for ordinary cloning', () => {
  expect(parseDatabasePointInTime(undefined, now)).toBeUndefined();
  expect(parseDatabasePointInTime(time, now)).toBe(time);
  expect(parseDatabasePointInTime('2000-02-29T00:00:00Z', now)).toBe('2000-02-29T00:00:00Z');
  expect(parseDatabasePointInTime('2026-01-01T00:00:00Z', now)).toBe('2026-01-01T00:00:00Z');
});

test('enforces inclusive provider bounds at nanosecond precision', () => {
  expect(() => assertDatabaseRecoveryWindow(time, window, now)).not.toThrow();
  expect(() => assertDatabaseRecoveryWindow(time.replace('789Z', '788Z'), window, now)).toThrow('outside');
  expect(() => assertDatabaseRecoveryWindow(time.replace('789Z', '790Z'), window, now)).toThrow('outside');
  expect(() => assertDatabaseRecoveryWindow(time, { ...window, enabled: false }, now)).toThrow('disabled');
  expect(() => assertDatabaseRecoveryWindow(time, {
    ...window, boundsSource: 'unknown', earliestRecoveryTime: null, latestRecoveryTime: null,
  }, now)).not.toThrow();
});
