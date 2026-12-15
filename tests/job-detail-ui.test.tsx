// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { jobConsoleUrls, type JobDetail, type JobExecution, type JobObservation } from '../packages/core/src/jobs';
import { JobDetailView } from '../apps/web/src/components/jobs/job-detail';
import { JobExecutionLogsPanel } from '../apps/web/src/components/jobs/job-execution-logs';
import { JobExecutionsPanel } from '../apps/web/src/components/jobs/job-executions';
import { JobImageDeploy } from '../apps/web/src/components/jobs/job-image-deploy';
import { resetProjectAccessCache } from '../apps/web/src/components/project-access';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
  resetProjectAccessCache();
});

const baseDetail: JobDetail = {
  origin: 'external',
  resourceId: '11111111-1111-4111-8111-111111111111',
  projectId: 'example-project',
  region: 'us-central1',
  jobName: 'billing-sync',
  target: { id: '22222222-2222-4222-8222-222222222222', projectId: 'example-project', displayName: 'Sandbox' },
  provisioned: true,
  disconnected: false,
  lastKnownStatus: 'active',
  environment: null,
  protectedEnvironments: [],
  capability: { canRun: true, canCancel: true, canManageSchedules: true, code: null, reason: null, requiresExternalWriteConfirmation: true },
  consoleUrls: jobConsoleUrls('example-project', 'us-central1', 'billing-sync'),
};

const obsWithUnavailableSchedule: JobObservation = {
  observedAt: '2026-12-02T12:00:00.000Z',
  taskCount: 3,
  parallelism: 2,
  maxRetries: 1,
  timeoutSeconds: 600,
  serviceAccount: 'runner@example-project.iam.gserviceaccount.com',
  containers: [
    {
      name: 'worker',
      image: 'gcr.io/example-project/etl:v2',
      env: [
        { name: 'MODE', source: 'literal' },
        { name: 'API_KEY', source: 'secret', secret: 'api-key', version: 'latest' },
      ],
    },
  ],
  conditions: [{ type: 'Ready', state: 'CONDITION_SUCCEEDED' }],
  secretVolumes: [{ name: 'certs', secret: 'tls-cert', items: [{ path: 'ca.pem', version: '1' }] }],
  scheduleDiscovery: { status: 'unavailable', schedules: [], errorCode: 'provider_permission_denied' },
};

describe('JobDetailView', () => {
  it('renders job config & Console links even when Scheduler discovery is unavailable', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/observe')) return Response.json(obsWithUnavailableSchedule);
      if (url.includes('/executions')) return Response.json({ executions: [] });
      return Response.json(baseDetail);
    }));

    render(<JobDetailView initialDetail={baseDetail} />);
    expect(await screen.findByText('gcr.io/example-project/etl:v2')).toBeTruthy();
    expect(screen.getByText('API_KEY')).toBeTruthy();
    expect(screen.getByText('secret:api-key@latest')).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^More actions for / }));
    });
    const menu = await screen.findByRole('menu');
    expect(within(menu).getByRole('menuitem', { name: /^GCP Console/ }).getAttribute('href')).toContain('billing-sync');
    fireEvent.keyDown(menu, { key: 'Escape' });

    const tabs = within(screen.getByRole('tablist')).getAllByRole('tab').map(t => t.textContent);
    expect(tabs).toEqual(['Overview', 'Executions', 'Schedule', 'Settings']);

    fireEvent.click(screen.getByRole('tab', { name: 'Schedule' }));
    expect(screen.getByText('Cloud Scheduler lookup unavailable')).toBeTruthy();
  });

  it('a Job Soldeck did not create: "Delete job…" in the header menu opens the deletion dialog', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/observe')) return Response.json(obsWithUnavailableSchedule);
      if (url.includes('/executions')) return Response.json({ executions: [] });
      if (url.endsWith(`/api/external-resources/${baseDetail.resourceId}/delete`)) return Response.json({
        resource: { id: baseDetail.resourceId, resourceType: 'job', nativeName: 'billing-sync' },
        permission: 'run.jobs.delete', warnings: [], blocker: null,
      });
      return Response.json(baseDetail);
    }));
    render(<JobDetailView initialDetail={baseDetail} />);
    await screen.findByText('gcr.io/example-project/etl:v2');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^More actions for / }));
    });
    const menu = await screen.findByRole('menu');
    await act(async () => {
      fireEvent.click(within(menu).getByRole('menuitem', { name: 'Delete job…' }));
    });
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByLabelText('Type billing-sync to confirm')).toBeTruthy();
  });

  it('shows unprovisioned and disconnected banners without fetching live GCP data', () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const { unmount } = render(<JobDetailView initialDetail={{ ...baseDetail, provisioned: false }} />);
    expect(screen.getByText('Not yet provisioned in GCP')).toBeTruthy();
    // Only the Google account check (what it may do in the project); nothing from Cloud Run.
    const accessCheck = `/api/cloud-targets/${baseDetail.target.id}/access`;
    const liveReads = () => fetchSpy.mock.calls.map(([input]) => String(input)).filter(url => url !== accessCheck);
    expect(liveReads()).toEqual([]);
    unmount();

    render(<JobDetailView initialDetail={{ ...baseDetail, provisioned: true, disconnected: true }} />);
    expect(screen.getByText('Project disconnected')).toBeTruthy();
    expect(liveReads()).toEqual([]);
  });

  it('links managed job breadcrumb to filtered resources and renders Settings Edit/Delete links', () => {
    vi.stubGlobal('fetch', vi.fn());
    render(
      <JobDetailView
        initialDetail={{
          ...baseDetail,
          origin: 'managed',
          provisioned: false,
          environment: { id: '33333333-3333-4333-8333-333333333333', name: 'staging', protectionTier: 'standard' },
        }}
      />,
    );
    const trail = screen.getByRole('navigation', { name: 'Breadcrumb' });
    expect(within(trail).getByRole('link', { name: 'staging' }).getAttribute('href'))
      .toBe('/projects/22222222-2222-4222-8222-222222222222/environments/33333333-3333-4333-8333-333333333333?tab=resources&kind=job');

    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
    expect(screen.getByRole('link', { name: /Edit configuration/ }).getAttribute('href'))
      .toBe('/projects/22222222-2222-4222-8222-222222222222/environments/33333333-3333-4333-8333-333333333333?tab=resources&kind=job&resource=11111111-1111-4111-8111-111111111111&action=edit');
    expect(screen.getByRole('link', { name: 'Delete job…' }).getAttribute('href'))
      .toBe('/projects/22222222-2222-4222-8222-222222222222/environments/33333333-3333-4333-8333-333333333333?tab=resources&kind=job&resource=11111111-1111-4111-8111-111111111111&action=delete');
  });

  it('disables Run job with the server reason when capability.canRun is false and uses contextEnvironmentId for external breadcrumb', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/observe')) return Response.json(obsWithUnavailableSchedule);
      if (url.includes('/executions')) return Response.json({ executions: [] });
      return Response.json(baseDetail);
    }));
    const restrictedReason = 'Job execution is restricted on this target.';
    render(
      <JobDetailView
        initialDetail={{
          ...baseDetail,
          capability: { canRun: false, canCancel: false, canManageSchedules: false, code: 'forbidden', reason: restrictedReason, requiresExternalWriteConfirmation: true },
        }}
        contextEnvironmentId="33333333-3333-4333-8333-333333333333"
      />,
    );
    const run = screen.getByRole<HTMLButtonElement>('button', { name: /Run job/ });
    expect(run.disabled).toBe(true);
    // The reason is the button's description and the visible notice, at once: the server's own reason
    // is known before the Google account check has answered, so it never says "Checking…" first.
    expect(document.getElementById(run.getAttribute('aria-describedby')!)?.textContent).toBe(restrictedReason);
    await waitFor(() => expect(document.getElementById(run.getAttribute('aria-describedby')!)?.textContent).toBe(restrictedReason));
    expect(screen.getByText('Job actions restricted')).toBeTruthy();
    const trail = screen.getByRole('navigation', { name: 'Breadcrumb' });
    expect(within(trail).getByRole('link', { name: 'example-project' }).getAttribute('href'))
      .toBe('/projects/22222222-2222-4222-8222-222222222222/environments/33333333-3333-4333-8333-333333333333?tab=resources&kind=job');
    // An External Job's configuration is read-only in Soldeck, and Settings says why.
    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
    expect(screen.getByText(/This Job is Existing in GCP: Soldeck did not create it, so its configuration is read-only here/)).toBeTruthy();
  });
});

describe('Job mutation dialogs & unknown submission handling', () => {
  const protectedExternalDetail: JobDetail = {
    ...baseDetail,
    jobName: 'nightly-etl',
    protectedEnvironments: [{ id: '33333333-3333-4333-8333-333333333333', name: 'production' }],
    consoleUrls: jobConsoleUrls('example-project', 'us-central1', 'nightly-etl'),
  };

  const obsWithSchedule: JobObservation = {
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
            schedule: { ...obsWithSchedule.scheduleDiscovery.schedules[0], state: 'PAUSED' },
          });
        }
      }
      if (url.endsWith('/observe')) return Response.json(obsWithSchedule);
      if (url.includes('/executions')) return Response.json({ executions: [] });
      return Response.json(protectedExternalDetail);
    }));

    render(<JobDetailView initialDetail={protectedExternalDetail} />);
    await screen.findByText('gcr.io/p/etl:1');
    fireEvent.click(screen.getByRole('tab', { name: 'Schedule' }));
    await screen.findByText('prod-nightly-etl');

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

    fireEvent.click(screen.getByRole('button', { name: 'Run job' }));
    expect(screen.queryByLabelText('Env name 1')).toBeNull();
    fireEvent.click(screen.getByLabelText(/I authorize Soldeck to start a one-off execution/));
    fireEvent.change(screen.getByLabelText('Type production to confirm Protected Environment'), { target: { value: 'production' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Run execution' }));
    });
    expect(await screen.findByText(/Correlation ID: corr-unk-2/)).toBeTruthy();
    expect(screen.getByText(/Use Refresh at the top of the page/)).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /^Refresh/ })).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    fireEvent.click(screen.getByLabelText(/I authorize Soldeck to pause a Cloud Scheduler trigger/));
    fireEvent.change(screen.getByLabelText('Type production to confirm Protected Environment'), { target: { value: 'production' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Confirm pause' }));
    });
    expect(await screen.findByText(/is now PAUSED/)).toBeTruthy();
  });
});

describe('JobExecutionsPanel & JobExecutionLogsPanel', () => {
  const managedDetail: JobDetail = {
    ...baseDetail,
    origin: 'managed',
    jobName: 'nightly-etl',
    capability: { ...baseDetail.capability, requiresExternalWriteConfirmation: false },
    consoleUrls: jobConsoleUrls('example-project', 'us-central1', 'nightly-etl'),
  };

  it('enables cancel only for running executions and triggers pagination', () => {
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
    const onSelect = vi.fn();
    const onLoadMore = vi.fn();
    const onRequestCancel = vi.fn();

    render(
      <JobExecutionsPanel
        detail={managedDetail}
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

  it('reuses startTime/endTime on log pagination, resets on severity change, and ignores stale responses', async () => {
    const execA: JobExecution = {
      name: 'exec-a',
      uid: 'uid-a',
      status: 'succeeded',
      startTime: '2026-12-02T10:00:00.000Z',
      completionTime: '2026-12-02T10:05:00.000Z',
      conditions: [],
      consoleUrl: 'https://console.cloud.google.com/run',
    };
    const execB: JobExecution = { ...execA, name: 'exec-b', uid: 'uid-b' };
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

    const { rerender } = render(<JobExecutionLogsPanel detail={managedDetail} execution={execA} />);
    expect(await screen.findByText('page-1')).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Load more logs' }));
    });
    expect(await screen.findByText('page-2')).toBeTruthy();

    const firstParams = new URL(requestedUrls[0], 'http://localhost').searchParams;
    const secondParams = new URL(requestedUrls[1], 'http://localhost').searchParams;
    expect(secondParams.get('startTime')).toBe(firstParams.get('startTime'));
    expect(secondParams.get('endTime')).toBe(firstParams.get('endTime'));

    fireEvent.click(screen.getByRole('button', { name: 'Errors+' }));
    rerender(<JobExecutionLogsPanel detail={managedDetail} execution={execB} />);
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

describe('Job image deploy', () => {
  const image = 'us-docker.pkg.dev/p/repo/report@sha256:' + 'a'.repeat(64);

  function renderPanel(props: Partial<Parameters<typeof JobImageDeploy>[0]> = {}) {
    const onDeployed = vi.fn();
    render(
      <JobImageDeploy
        environmentId="env-1" cloudTargetId="t-1" resourceId="job-1" jobName="report" currentImage="us-docker.pkg.dev/p/repo/report@sha256:old"
        protectedName={null} unavailableReason={null} onDeployed={onDeployed} {...props}
      />,
    );
    return { onDeployed };
  }

  it('deploys a digest only after the digest is typed again, through stage_image', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ id: 'dep-1' }, { status: 202 }));
    vi.stubGlobal('fetch', fetchMock);
    const { onDeployed } = renderPanel();
    fireEvent.click(screen.getByRole('button', { name: /Deploy image/ }));
    // A registry Soldeck does not support is refused on the page, with what is supported.
    fireEvent.change(screen.getByLabelText(/^Image to deploy$/), { target: { value: 'registry.gitlab.com/acme/report:1' } });
    expect(screen.getByText(/Images from registry\.gitlab\.com are not supported yet\./)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/^Image to deploy$/), { target: { value: image } });
    const confirm = screen.getByRole<HTMLButtonElement>('button', { name: 'Confirm deploy' });
    expect(confirm.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/Type the image again to confirm/), { target: { value: image } });
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    await waitFor(() => expect(onDeployed).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/environments/env-1/deployments');
    expect(JSON.parse(String(init?.body))).toEqual({ managedResourceId: 'job-1', action: 'stage_image', image, confirmationText: image });
    expect(screen.getByText('Image deployment queued')).toBeTruthy();
  });

  it('shows the running digest with the tag it was deployed from, from the deployments Soldeck recorded', async () => {
    const digest = 'sha256:' + 'ab12cd34ef56'.padEnd(64, '0');
    const running = `docker.io/library/nginx@${digest}`;
    const fetchMock = vi.fn(async (_url: string) => Response.json({ deployments: [
      { id: 'dep-2', image: running, imageReference: 'docker.io/library/nginx:1.27' },
    ] }));
    vi.stubGlobal('fetch', fetchMock);
    renderPanel({ currentImage: running });
    await waitFor(() => expect(screen.getByTestId('job-current-image').textContent).toBe('nginx:1.27 (sha256:ab12cd34ef56…)'));
    expect(fetchMock.mock.calls[0][0]).toBe('/api/environments/env-1/deployments?managedResourceId=job-1');
  });

  it('without run.jobs.update deploy is disabled with that reason, and an unprovisioned Job says why', () => {
    const denied = "Your Google account doesn't have run.jobs.update in Demo.";
    renderPanel({ unavailableReason: denied });
    const button = screen.getByRole<HTMLButtonElement>('button', { name: /Deploy image/ });
    expect(button.disabled).toBe(true);
    expect(button.title).toBe(denied);
    expect(screen.getByText(denied)).toBeTruthy();
    cleanup();
    renderPanel({ unavailableReason: 'This Job is not provisioned yet.' });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: /Deploy image/ }).disabled).toBe(true);
    expect(screen.getByText('This Job is not provisioned yet.')).toBeTruthy();
  });
});
