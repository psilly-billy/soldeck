// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { jobConsoleUrls, type JobDetail, type JobObservation } from '../packages/core/src/jobs';
import { JobDetailView } from '../apps/web/src/components/jobs/job-detail';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

const protectedExternalDetail: JobDetail = {
  origin: 'external',
  resourceId: '11111111-1111-4111-8111-111111111111',
  projectId: 'example-project',
  region: 'us-central1',
  jobName: 'nightly-etl',
  target: { id: '22222222-2222-4222-8222-222222222222', projectId: 'example-project', displayName: 'Sandbox' },
  provisioned: true,
  disconnected: false,
  lastKnownStatus: 'active',
  environment: null,
  protectedEnvironments: [{ id: '33333333-3333-4333-8333-333333333333', name: 'production' }],
  capability: { canRun: true, canCancel: true, canManageSchedules: true, code: null, reason: null, requiresExternalWriteConfirmation: true },
  consoleUrls: jobConsoleUrls('example-project', 'us-central1', 'nightly-etl'),
};

const obs: JobObservation = {
  observedAt: '2026-12-02T12:00:00.000Z',
  containers: [{ name: 'main', image: 'gcr.io/p/etl:1', env: [] }],
  conditions: [],
  secretVolumes: [],
  scheduleDiscovery: {
    status: 'complete',
    schedules: [{
      name: 'projects/example-project/locations/us-central1/jobs/prod-nightly-etl',
      location: 'us-central1',
      state: 'ENABLED',
      schedule: '0 2 * * *',
      timeZone: 'Etc/UTC',
      consoleUrl: 'https://console.cloud.google.com/cloudscheduler',
    }],
  },
};

describe('Job mutation dialogs & unknown submission handling', () => {
  it('serializes clear args ([]), env overrides, and confirmations on run, and retains correlationId on submission_unknown', async () => {
    const postCalls: Array<{ url: string; body: unknown }> = [];
    let runAttempt = 0;

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        postCalls.push({ url, body: JSON.parse(String(init.body)) });
        if (url.endsWith('/run')) {
          runAttempt += 1;
          if (runAttempt === 1) {
            return Response.json({ correlationId: 'corr-run-1', submission: { operationName: 'ops/123' } }, { status: 202 });
          }
          return Response.json(
            { error: 'Cloud Run timed out.', code: 'submission_unknown', correlationId: 'corr-unk-2' },
            { status: 502 },
          );
        }
        if (url.endsWith('/schedule')) {
          return Response.json({
            correlationId: 'corr-sched-1',
            schedule: { ...obs.scheduleDiscovery.schedules[0], state: 'PAUSED' },
          });
        }
      }
      if (url.endsWith('/observe')) return Response.json(obs);
      if (url.includes('/executions')) return Response.json({ executions: [] });
      return Response.json(protectedExternalDetail);
    }));

    render(<JobDetailView initialDetail={protectedExternalDetail} />);
    await screen.findByText('gcr.io/p/etl:1');
    fireEvent.click(screen.getByRole('tab', { name: 'Schedule' }));
    await screen.findByText('prod-nightly-etl');

    // Open Run dialog & configure clear args + env override + taskCount + confirmations
    fireEvent.click(screen.getByRole('button', { name: 'Run job' }));
    const submitRun = screen.getByRole<HTMLButtonElement>('button', { name: 'Run execution' });
    expect(submitRun.disabled).toBe(true);

    fireEvent.click(screen.getByLabelText('Clear arguments (empty)'));
    fireEvent.click(screen.getByRole('button', { name: 'Add env var' }));
    fireEvent.change(screen.getByLabelText('Env name 1'), { target: { value: 'BATCH' } });
    fireEvent.change(screen.getByLabelText('Env value 1'), { target: { value: '42' } });
    fireEvent.change(screen.getByLabelText('Task count override'), { target: { value: '2' } });
    fireEvent.click(screen.getByLabelText(/I authorize Soldeck to start a one-off execution/));
    fireEvent.change(screen.getByLabelText('Type production to confirm Protected Environment'), { target: { value: 'production' } });
    expect(submitRun.disabled).toBe(false);

    await act(async () => {
      fireEvent.click(submitRun);
    });

    expect(postCalls[0].body).toEqual({
      requestId: expect.stringMatching(/^[0-9a-f-]{36}$/i),
      externalWriteConfirmed: true,
      protectedEnvironmentConfirmations: [{ environmentId: '33333333-3333-4333-8333-333333333333', confirmationText: 'production' }],
      containerName: 'main',
      args: [],
      env: [{ name: 'BATCH', value: '42' }],
      taskCount: 2,
    });
    expect(await screen.findByText(/Execution request accepted by GCP/)).toBeTruthy();

    // Second run returns 502 submission_unknown; verify correlationId & Refresh/Console without auto-retry
    fireEvent.click(screen.getByRole('button', { name: 'Run job' }));
    // Previous overrides must have been cleared on reopen!
    expect(screen.queryByLabelText('Env name 1')).toBeNull();
    fireEvent.click(screen.getByLabelText(/I authorize Soldeck to start a one-off execution/));
    fireEvent.change(screen.getByLabelText('Type production to confirm Protected Environment'), { target: { value: 'production' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Run execution' }));
    });
    expect(await screen.findByText(/Correlation ID: corr-unk-2/)).toBeTruthy();
    // The notice points at the header Refresh (the page's one Refresh) instead of adding its own.
    expect(screen.getByText(/Use Refresh at the top of the page/)).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /^Refresh/ })).toHaveLength(1);

    // Pause Cloud Scheduler trigger
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    fireEvent.click(screen.getByLabelText(/I authorize Soldeck to pause a Cloud Scheduler trigger/));
    fireEvent.change(screen.getByLabelText('Type production to confirm Protected Environment'), { target: { value: 'production' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Confirm pause' }));
    });
    expect(await screen.findByText(/is now PAUSED/)).toBeTruthy();
  });
});
