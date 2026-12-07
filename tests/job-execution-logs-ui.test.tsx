// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { jobConsoleUrls, type JobDetail, type JobExecution } from '../packages/core/src/jobs';
import { JobExecutionLogsPanel } from '../apps/web/src/components/jobs/job-execution-logs';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const detail: JobDetail = {
  origin: 'managed',
  resourceId: '11111111-1111-4111-8111-111111111111',
  projectId: 'soldeck-sandbox',
  region: 'us-central1',
  jobName: 'nightly-etl',
  target: { id: '22222222-2222-4222-8222-222222222222', projectId: 'soldeck-sandbox', displayName: 'Sandbox' },
  provisioned: true,
  disconnected: false,
  lastKnownStatus: 'active',
  environment: null,
  protectedEnvironments: [],
  capability: { canRun: true, canCancel: true, canManageSchedules: true, code: null, reason: null, requiresExternalWriteConfirmation: false },
  consoleUrls: jobConsoleUrls('soldeck-sandbox', 'us-central1', 'nightly-etl'),
};

const execA: JobExecution = {
  name: 'exec-a',
  uid: 'uid-a',
  status: 'succeeded',
  startTime: '2026-12-02T10:00:00.000Z',
  completionTime: '2026-12-02T10:05:00.000Z',
  conditions: [],
  consoleUrl: 'https://console.cloud.google.com/run',
};

const execB: JobExecution = {
  ...execA,
  name: 'exec-b',
  uid: 'uid-b',
};

describe('JobExecutionLogsPanel', () => {
  it('reuses startTime/endTime on pagination, resets on severity change, and ignores stale responses', async () => {
    const requestedUrls: string[] = [];
    let resolveSlowExecA: ((value: Response) => void) | undefined;

    vi.stubGlobal('fetch', vi.fn((url: string) => {
      requestedUrls.push(url);
      if (url.includes('/exec-a/logs') && requestedUrls.length === 1) {
        return Promise.resolve(Response.json({
          entries: [{ timestamp: '2026-12-02T10:01:00Z', severity: 'INFO', message: 'page-1' }],
          nextPageToken: 'tok-2',
        }));
      }
      if (url.includes('pageToken=tok-2')) {
        return Promise.resolve(Response.json({
          entries: [{ timestamp: '2026-12-02T10:02:00Z', severity: 'INFO', message: 'page-2' }],
        }));
      }
      if (url.includes('severity=errors') && url.includes('/exec-a/logs')) {
        return new Promise<Response>(resolve => {
          resolveSlowExecA = resolve;
        });
      }
      return Promise.resolve(Response.json({
        entries: [{ timestamp: '2026-12-02T10:03:00Z', severity: 'ERROR', message: 'exec-b-error' }],
      }));
    }));

    const { rerender } = render(<JobExecutionLogsPanel detail={detail} execution={execA} />);
    expect(await screen.findByText('page-1')).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Load more logs' }));
    });
    expect(await screen.findByText('page-2')).toBeTruthy();

    const firstParams = new URL(requestedUrls[0], 'http://localhost').searchParams;
    const secondParams = new URL(requestedUrls[1], 'http://localhost').searchParams;
    expect(secondParams.get('startTime')).toBe(firstParams.get('startTime'));
    expect(secondParams.get('endTime')).toBe(firstParams.get('endTime'));

    // Start slow errors request on exec-a, then switch to exec-b before it resolves.
    fireEvent.click(screen.getByRole('button', { name: 'Errors+' }));
    rerender(<JobExecutionLogsPanel detail={detail} execution={execB} />);
    expect(await screen.findByText('exec-b-error')).toBeTruthy();

    await act(async () => {
      resolveSlowExecA?.(Response.json({
        entries: [{ timestamp: '2026-12-02T10:04:00Z', severity: 'ERROR', message: 'stale-exec-a' }],
      }));
    });
    expect(screen.queryByText('stale-exec-a')).toBeNull();
    expect(screen.getByText('exec-b-error')).toBeTruthy();
  });
});
