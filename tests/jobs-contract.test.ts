import { expect, test } from 'vitest';
import {
  parseJobCancelRequest, parseJobExecutionName, parseJobExecutionsQuery, parseJobLogsQuery,
  parseJobRunRequest, parseJobScheduleRequest,
} from '../packages/core/src';

test('strictly validates execution names and query bounds', () => {
  expect(parseJobExecutionName('batch-a123')).toBe('batch-a123');
  for (const name of ['jobs/batch', 'a\\b', 'a..b', 'ab?', 'ab#', '%2f', 'ab%252f', 'a\n']) {
    expect(() => parseJobExecutionName(name)).toThrow();
  }
  expect(parseJobExecutionsQuery(new URLSearchParams())).toEqual({ pageSize: 25 });
  expect(() => parseJobExecutionsQuery(new URLSearchParams({ pageSize: '101' }))).toThrow();
  expect(() => parseJobExecutionsQuery(new URLSearchParams('pageSize=1&pageSize=2'))).toThrow();
  expect(() => parseJobExecutionsQuery(new URLSearchParams({ pageToken: 'é'.repeat(4097) }))).toThrow();
  const now = Date.parse('2026-01-08T00:00:00Z');
  expect(parseJobLogsQuery(new URLSearchParams(), now)).toMatchObject({ severity: 'all', limit: 50 });
  expect(parseJobLogsQuery(new URLSearchParams({ startTime: '2026-01-01T00:00:00Z' }), now)).toMatchObject({ startTime: '2026-01-01T00:00:00Z' });
  expect(() => parseJobLogsQuery(new URLSearchParams({ startTime: '2025-12-31T23:59:59Z' }), now)).toThrow();
  expect(() => parseJobLogsQuery(new URLSearchParams({ severity: 'error' }), now)).toThrow();
});

test('allows empty args and preserves whitespace in overrides, rejecting unknown and reserved fields', () => {
  expect(parseJobRunRequest({ args: [], env: [{ name: 'VAR', value: '  ' }], taskCount: 10000, timeoutSeconds: 604800 }))
    .toMatchObject({ args: [], env: [{ name: 'VAR', value: '  ' }], taskCount: 10000, timeoutSeconds: 604800 });
  for (const input of [
    { requestId: 'invalid' }, { requestId: null }, { overrides: {} }, { args: ['\0'] }, { taskCount: 0 }, { taskCount: '2' }, { timeoutSeconds: 604801 },
    { args: Array(101).fill('a') }, { env: [{ name: 'has-dash', value: '' }] }, { env: [{ name: 'PORT', value: '' }] },
    { env: [{ name: 'X_GOOGLE_INTERNAL', value: '' }] }, { env: [{ name: 'DUP', value: '' }, { name: 'DUP', value: 'a' }] },
  ]) expect(() => parseJobRunRequest(input)).toThrow();
  expect(() => parseJobCancelRequest({ expectedExecutionUid: 'uid', extra: true })).toThrow();
  expect(() => parseJobScheduleRequest({ action: 'pause', schedulerName: 'projects/x/locations/y/jobs/%2Fa' })).toThrow();
});

