// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { jobConsoleUrls, type JobDetail, type JobObservation } from '../packages/core/src/jobs';
import { JobDetailView } from '../apps/web/src/components/jobs/job-detail';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

const baseDetail: JobDetail = {
  origin: 'external',
  resourceId: '11111111-1111-4111-8111-111111111111',
  projectId: 'soldeck-sandbox',
  region: 'us-central1',
  jobName: 'billing-sync',
  target: { id: '22222222-2222-4222-8222-222222222222', projectId: 'soldeck-sandbox', displayName: 'Sandbox' },
  provisioned: true,
  disconnected: false,
  lastKnownStatus: 'active',
  environment: null,
  protectedEnvironments: [],
  capability: { canRun: true, canCancel: true, canManageSchedules: true, code: null, reason: null, requiresExternalWriteConfirmation: true },
  consoleUrls: jobConsoleUrls('soldeck-sandbox', 'us-central1', 'billing-sync'),
};

const obsWithUnavailableSchedule: JobObservation = {
  observedAt: '2026-12-02T12:00:00.000Z',
  taskCount: 3,
  parallelism: 2,
  maxRetries: 1,
  timeoutSeconds: 600,
  serviceAccount: 'runner@soldeck-sandbox.iam.gserviceaccount.com',
  containers: [
    {
      name: 'worker',
      image: 'gcr.io/soldeck-sandbox/etl:v2',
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
    expect(await screen.findByText('gcr.io/soldeck-sandbox/etl:v2')).toBeTruthy();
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

  it('shows unprovisioned and disconnected banners without fetching live GCP data', () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const { unmount } = render(<JobDetailView initialDetail={{ ...baseDetail, provisioned: false }} />);
    expect(screen.getByText('Not yet provisioned in GCP')).toBeTruthy();
    expect(fetchSpy).not.toHaveBeenCalled();
    unmount();

    render(<JobDetailView initialDetail={{ ...baseDetail, provisioned: true, disconnected: true }} />);
    expect(screen.getByText('Project disconnected')).toBeTruthy();
    expect(fetchSpy).not.toHaveBeenCalled();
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
    expect(screen.getByRole('link', { name: /^Delete$/ }).getAttribute('href'))
      .toBe('/projects/22222222-2222-4222-8222-222222222222/environments/33333333-3333-4333-8333-333333333333?tab=resources&kind=job&resource=11111111-1111-4111-8111-111111111111&action=delete');
  });

  it('keeps viewer role read-only with Run job disabled and uses contextEnvironmentId for external breadcrumb', () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/observe')) return Response.json(obsWithUnavailableSchedule);
      if (url.includes('/executions')) return Response.json({ executions: [] });
      return Response.json(baseDetail);
    }));
    render(
      <JobDetailView
        initialDetail={{
          ...baseDetail,
          capability: { canRun: false, canCancel: false, canManageSchedules: false, code: 'forbidden', reason: 'Viewers cannot run jobs.', requiresExternalWriteConfirmation: true },
        }}
        contextEnvironmentId="33333333-3333-4333-8333-333333333333"
      />,
    );
    const run = screen.getByRole<HTMLButtonElement>('button', { name: /Run job/ });
    expect(run.disabled).toBe(true);
    // The reason is the button's description and the visible notice.
    expect(document.getElementById(run.getAttribute('aria-describedby')!)?.textContent).toBe('Viewers cannot run jobs.');
    expect(screen.getByText('Job actions restricted')).toBeTruthy();
    const trail = screen.getByRole('navigation', { name: 'Breadcrumb' });
    expect(within(trail).getByRole('link', { name: 'soldeck-sandbox' }).getAttribute('href'))
      .toBe('/projects/22222222-2222-4222-8222-222222222222/environments/33333333-3333-4333-8333-333333333333?tab=resources&kind=job');
    // Round 12: an External Job's configuration is read-only in Soldeck, and Settings says why.
    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
    expect(screen.getByText(/This Job is Existing in GCP: Soldeck did not create it, so its configuration is read-only here/)).toBeTruthy();
  });
});
