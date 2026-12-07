// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { jobConsoleUrls, type JobDetail, type JobExecution } from '../packages/core/src/jobs';
import { JobExecutionsPanel } from '../apps/web/src/components/jobs/job-executions';

afterEach(() => {
  cleanup();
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

const executions: JobExecution[] = [
  {
    name: 'nightly-etl-run1',
    uid: 'uid-1',
    status: 'running',
    taskCount: 4,
    runningCount: 2,
    succeededCount: 2,
    durationSeconds: 75,
    conditions: [],
    consoleUrl: 'https://console.cloud.google.com/run/jobs/executions/details/us-central1/nightly-etl-run1',
  },
  {
    name: 'nightly-etl-run0',
    uid: 'uid-0',
    status: 'succeeded',
    taskCount: 4,
    succeededCount: 4,
    durationSeconds: 40,
    conditions: [],
    consoleUrl: 'https://console.cloud.google.com/run/jobs/executions/details/us-central1/nightly-etl-run0',
  },
];

describe('JobExecutionsPanel', () => {
  it('enables cancel only for running executions and triggers pagination', () => {
    const onSelect = vi.fn();
    const onLoadMore = vi.fn();
    const onRequestCancel = vi.fn();

    render(
      <JobExecutionsPanel
        detail={detail}
        executions={executions}
        loading={false}
        loadingMore={false}
        hasMore
        error=""
        selectedName="nightly-etl-run1"
        onSelect={onSelect}
        onLoadMore={onLoadMore}
        onRequestCancel={onRequestCancel}
      />,
    );

    const cancelRunning = screen.getByRole<HTMLButtonElement>('button', { name: 'Cancel nightly-etl-run1' });
    const cancelSucceeded = screen.getByRole<HTMLButtonElement>('button', { name: 'Cancel nightly-etl-run0' });
    expect(cancelRunning.disabled).toBe(false);
    expect(cancelSucceeded.disabled).toBe(true);

    fireEvent.click(cancelRunning);
    expect(onRequestCancel).toHaveBeenCalledWith(executions[0]);

    fireEvent.click(screen.getByRole('button', { name: 'Load more executions' }));
    expect(onLoadMore).toHaveBeenCalledTimes(1);
  });
});
