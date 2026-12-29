// @vitest-environment jsdom
import { afterEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { GitBranchPoll, GitDeploymentSourceSummary } from '../packages/core/src';

vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => (
    <a href={href} {...props}>{children}</a>
  ),
}));

import { ServiceDetail } from '../apps/web/src/components/services/service-detail';
import { SensitiveProvider } from '../apps/web/src/components/sensitive';
import { initialPushDetection } from '../apps/web/src/components/services/push-detection-picker';
import { ServiceGitDeployment } from '../apps/web/src/components/services/service-git-deployment';
import { resetProjectAccessCache } from '../apps/web/src/components/project-access';
import { ALL_CHECKED_PERMISSIONS, summarizeProjectAccess } from '../packages/core/src/gcp-permissions';

/** The answer of GET /api/cloud-targets/{id}/access when the account holds `granted`. */
function accessAnswer(projectId: string, granted: readonly string[]) {
  return Response.json({
    project: { cloudTargetId: 'tgt', projectId, name: 'Demo' },
    access: summarizeProjectAccess(projectId, granted, 'you@example.com'),
  });
}
const WITHOUT_SERVICE_UPDATE = ALL_CHECKED_PERMISSIONS.filter(permission => permission !== 'run.services.update');
const NO_UPDATE_REASON = "Your Google account doesn't have run.services.update in Demo.";

test('keeps legacy automatic GitHub sources on webhooks and uses polling when enabling a manual source', () => {
  const config = { sourceType: 'git_cloud_build', repo: 'octocat/app', branch: 'main', buildStrategy: 'dockerfile',
    githubInstallationId: '42', githubRepositoryId: '51' } as const;
  expect(initialPushDetection(config)).toBe('webhook');
  expect(initialPushDetection({ ...config, automaticDeploy: false, webhookMode: 'candidate' })).toBe('webhook');
  expect(initialPushDetection({ ...config, automaticDeploy: false })).toBe('poll');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  resetProjectAccessCache();
});

describe('ServiceDetail UI (PR 1)', () => {
  test('selects a private GitHub App repository and a branch from paginated installation choices', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) => {
      const url = new URL(String(input), 'https://soldeck.example');
      if (options?.method === 'POST') return Response.json({}, { status: 202 });
      if (url.searchParams.has('repositoryId')) return Response.json({ items: ['main', 'release/app'] });
      if (url.searchParams.get('page') === '2') return Response.json({
        items: [{ id: '51', name: 'octocat/build', private: true, defaultBranch: 'main' }],
      });
      if (url.searchParams.has('installationId')) return Response.json({ items: [], nextPage: 2 });
      return Response.json({ available: true, installations: [{ id: '42', accountLogin: 'octocat' }] });
    });
    const onSaved = vi.fn();
    render(<ServiceGitDeployment url="/deployments" resourceId="svc" permissionReason={null} githubAppAvailable
      protectedName={null} promotionPaused={false} migrationJobs={[]} trafficPercent={() => 0} onSaved={onSaved} onRevisions={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Set up Git source' }));
    expect((await screen.findByRole('link', { name: /Connect another GitHub account/ })).getAttribute('href')).toContain('/api/github/app/start?serviceId=');
    fireEvent.click(await screen.findByRole('button', { name: 'Load more repositories' }));
    await screen.findByRole('option', { name: '•••••••/build (private)' });
    fireEvent.change(screen.getByLabelText('GitHub repository'), { target: { value: '51' } });
    await screen.findByRole('option', { name: 'release/app' });
    fireEvent.change(screen.getByLabelText('Branch'), { target: { value: 'release/app' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Git source' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    const [, request] = fetchMock.mock.calls.find(([, options]) => options?.method === 'POST')!;
    expect(JSON.parse(String(request?.body)).source).toMatchObject({
      githubInstallationId: '42', githubRepositoryId: '51', repo: 'octocat/build', branch: 'release/app', pushDetection: 'poll',
    });
  });

  test('shows branch polling without a stale webhook delivery', () => {
    const props = {
      url: '/deployments', resourceId: 'svc', permissionReason: null,
      protectedName: null, promotionPaused: false, migrationJobs: [],
      trafficPercent: () => 0, onSaved: vi.fn(), onRevisions: vi.fn(),
    };
    render(<ServiceGitDeployment {...props} source={{
      authorized: true,
      config: { sourceType: 'git_cloud_build', repo: 'octocat/build', branch: 'release/app',
        buildStrategy: 'dockerfile', githubInstallationId: '42', githubRepositoryId: '51',
        automaticDeploy: true, pushDetection: 'poll' },
      lastBranchPoll: {
        commitSha: 'a'.repeat(40),
        checkedAt: '2026-11-28T10:05:00.000Z',
        attemptedAt: '2026-11-28T10:05:00.000Z',
        status: 'succeeded',
        errorCode: null,
        errorMessage: null,
        retryAt: null,
      },
      lastWebhookDelivery: { commitSha: 'b'.repeat(40), receivedAt: '2026-11-28T10:00:00.000Z', outcome: 'queued' },
    }} />);
    expect(screen.getByText('Branch polling')).toBeTruthy();
    expect(screen.getByText('Last branch check')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'a'.repeat(12) }).getAttribute('href')).toContain('a'.repeat(40));
    expect(screen.queryByText('Last verified push')).toBeNull();
    expect(screen.queryByText('Awaiting first delivery')).toBeNull();
  });

  test('configures protected webhook staging and shows a verified delivery with the staged revision', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({}, { status: 202 }));
    const onSaved = vi.fn();
    const props = {
      url: '/api/environments/env/deployments?managedResourceId=svc', resourceId: 'svc', permissionReason: null,
      webhookUrl: 'https://receiver.example/github/webhook', protectedName: 'production', promotionPaused: false,
      migrationJobs: [{ id: 'job-1', name: 'schema' }], trafficPercent: () => 0, onSaved, onRevisions: vi.fn(),
    };
    const { rerender } = render(<ServiceGitDeployment {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Set up Git source' }));
    fireEvent.change(screen.getByLabelText('GitHub repository'), { target: { value: 'example/checkout' } });
    fireEvent.change(screen.getByLabelText('Pre-deploy migration Job'), { target: { value: 'job-1' } });
    expect((screen.getByLabelText('On verified push') as HTMLSelectElement).value).toBe('candidate');
    const save = screen.getByRole('button', { name: 'Save Git source' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/Enter the exact Environment name/), { target: { value: 'production' } });
    fireEvent.click(save);
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    const posted = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(posted).toMatchObject({ confirmationText: 'production', source: { automaticDeploy: false, webhookMode: 'candidate' } });

    const source = { config: posted.source, authorized: true, migrationJobName: 'schema' };
    rerender(<ServiceGitDeployment {...props} source={source} />);
    expect(screen.getByText('Awaiting first delivery')).toBeTruthy();
    const webhookToggle = screen.getByRole('button', { name: 'Hidden webhook URL. Press Enter to show.' });
    fireEvent.click(webhookToggle);
    expect(webhookToggle.textContent).toContain(props.webhookUrl);

    const commitSha = 'b'.repeat(40);
    const receivedAt = '2026-11-28T10:00:00.000Z';
    rerender(<ServiceGitDeployment {...props} source={{ ...source, lastWebhookDelivery: { commitSha, receivedAt, outcome: 'queued' } }}
      deployment={{ id: 'deployment-1', status: 'succeeded', mode: 'candidate', rolloutOutcome: 'staged',
        revisionName: 'checkout-001', migrationJobId: 'job-1', commitSha, actor: 'github:dev', createdAt: receivedAt, completedAt: receivedAt }} />);
    expect(screen.getByText('Connected')).toBeTruthy();
    expect(screen.getByText('Last verified push')).toBeTruthy();
    expect(screen.getByRole('link', { name: commitSha.slice(0, 12) }).getAttribute('href')).toContain(commitSha);
    expect(screen.getByText('schema · Complete')).toBeTruthy();
    expect(screen.getByText('Staged for manual promotion')).toBeTruthy();
  });

  test('renders ingress vs auth separately, desired vs effective traffic, drift, paginated revisions, and revision-filtered logs', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('revisionsPageToken=page-2')) {
        return new Response(JSON.stringify({
          resourceId: 'svc-1',
          resourceType: 'service',
          nativeName: 'checkout-api',
          region: 'europe-west1',
          ownership: 'managed',
          liveStatus: 'ready',
          observedAt: '2026-11-28T10:00:05.000Z',
          consoleUrl: 'https://console.cloud.google.com/run/detail/europe-west1/checkout-api/metrics?project=demo-proj',
          revisionsOrExecutions: [
            {
              id: 'checkout-api-00001-old',
              label: 'checkout-api-00001-old',
              status: 'ready',
              createdAt: '2026-11-27T09:00:00.000Z',
              trafficPercent: 0,
              // An image pulled through Soldeck's ghcr.io repository: pages name it as on ghcr.io, also on hover.
              image: 'europe-west1-docker.pkg.dev/demo-proj/soldeck-ghcr/acme/checkout@sha256:old',
            },
          ],
          logs: [],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }

      if (url.includes('/observability/logs')) {
        const params = new URL(url, 'http://localhost').searchParams;
        if (params.get('pageToken') === 'older-logs') return Response.json({
          entries: [{ timestamp: '2026-11-28T09:55:59.000Z', severity: 'ERROR', message: 'Older revision log' }],
        });
        return Response.json({
          entries: [{ timestamp: '2026-11-28T09:59:59.000Z', severity: 'ERROR', message: 'Revision-scoped boom' }],
          nextPageToken: 'older-logs',
        });
      }
      if (url.includes('/observability/metrics')) return Response.json({
        requestStatus: 'ok', latencyStatus: 'permission_denied',
        revisions: [{ revisionName: 'checkout-api-00002-new', requestCount: 40, errorRate: 0.025, p95LatencyMs: null }],
      });

      return new Response(JSON.stringify({
        resourceId: 'svc-1',
        resourceType: 'service',
        nativeName: 'checkout-api',
        region: 'europe-west1',
        ownership: 'managed',
        liveStatus: 'ready',
        serviceUrl: 'https://checkout-api-xyz.run.app',
        observedAt: '2026-11-28T10:00:00.000Z',
        consoleUrl: 'https://console.cloud.google.com/run/detail/europe-west1/checkout-api/metrics?project=demo-proj',
        revisionsNextPageToken: 'page-2',
        serviceOverview: {
          nativeResourceName: 'projects/demo-proj/locations/europe-west1/services/checkout-api',
          uri: 'https://checkout-api-xyz.run.app',
          ingress: 'INGRESS_TRAFFIC_ALL',
          authentication: {
            state: 'authentication_required',
            invokerIamDisabled: false,
            allUsersInvoker: false,
            detail: 'Cloud Run IAM authentication is required to invoke this service.',
          },
          serviceAccount: 'sdw-abc@demo-proj.iam.gserviceaccount.com',
          latestReadyRevision: 'checkout-api-00002-new',
          latestCreatedRevision: 'checkout-api-00002-new',
          conditions: [{ type: 'Ready', state: 'CONDITION_SUCCEEDED' }],
          desiredTraffic: [
            { type: 'revision', revision: 'checkout-api-00002-new', percent: 100, tag: 'prod' },
          ],
          effectiveTraffic: [
            { type: 'revision', revision: 'checkout-api-00002-new', percent: 80, tag: 'prod' },
            { type: 'revision', revision: 'checkout-api-00001-old', percent: 20 },
          ],
          cpu: '2',
          memory: '1Gi',
          port: 8080,
          concurrency: 80,
          timeout: '300s',
          minInstances: 0,
          maxInstances: 5,
          image: 'europe-west1-docker.pkg.dev/demo-proj/app/checkout@sha256:new',
          envVarNames: ['NODE_ENV', 'LOG_LEVEL'],
          secretRefs: [{ envName: 'DATABASE_URL', secret: 'db-url', version: '3' }],
        },
        revisionsOrExecutions: [
          {
            id: 'checkout-api-00002-new',
            label: 'checkout-api-00002-new',
            status: 'ready',
            createdAt: '2026-11-28T09:00:00.000Z',
            trafficPercent: 80,
            tags: ['prod'],
            image: 'europe-west1-docker.pkg.dev/demo-proj/app/checkout@sha256:new',
          },
        ],
        logs: [
          { timestamp: '2026-11-28T09:59:00.000Z', severity: 'INFO', message: 'All revisions healthy' },
        ],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <ServiceDetail
        origin="managed"
        resourceId="svc-1"
        serviceName="checkout-api"
        region="europe-west1"
        lastKnownStatus="healthy"
        consoleUrl="https://console.cloud.google.com/run/detail/europe-west1/checkout-api/metrics?project=demo-proj"
        provisioned={true}
        disconnected={false}
        observeBaseUrl="/api/environments/env-1/observe?resourceId=svc-1"
        target={{ id: 'tgt-1', projectId: 'demo-proj', displayName: 'Demo' }}
        environment={{ id: 'env-1', name: 'default', protectionTier: 'standard', applicationName: 'demo-proj' }}
        appliedSpec={{ cpuPreset: '1', memoryPreset: '1Gi', port: 8080, minInstances: 0, maxInstances: 5, ingress: 'public' }}
        deployments={[
          {
            id: 'dep-1',
            commitSha: 'abcdef1234567890abcdef1234567890abcdef12',
            actor: 'alice@example.test',
            status: 'succeeded',
            revisionName: 'checkout-api-00002-new',
            createdAt: '2026-11-28T08:59:00.000Z',
            completedAt: '2026-11-28T09:00:00.000Z',
          },
        ]}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('All ingress (internet + internal)')).toBeTruthy();
    });
    // Which revision serves, and that the newest one (the latest settings) is among them.
    expect(screen.getByTestId('serving-settings').textContent).toBe(
      'Serving: checkout-api-00002-new (80%), checkout-api-00001-old (20%). Revision checkout-api-00002-new has the latest settings; the others may have earlier ones.');
    const trail = screen.getByRole('navigation', { name: 'Breadcrumb' });
    expect(within(trail).getByRole('link', { name: 'Projects' }).getAttribute('href')).toBe('/');
    expect(within(trail).getByRole('link', { name: 'demo-proj' }).getAttribute('href')).toBe('/projects/tgt-1');
    expect(within(trail).getByRole('link', { name: 'default' }).getAttribute('href')).toBe('/projects/tgt-1/environments/env-1?tab=resources&kind=service');
    expect(within(trail).getByText('checkout-api').getAttribute('aria-current')).toBe('page');
    expect(screen.queryByText('demo-proj / default')).toBeNull();
    expect(within(screen.getByRole('tablist')).getAllByRole('tab').map(t => t.textContent)).toEqual([
      'Overview', 'Deployments2+', 'Logs & Metrics', 'Settings',
    ]);
    expect(screen.getByText('Authentication required')).toBeTruthy();
    expect(screen.getByText('Desired differs from effective')).toBeTruthy();
    // Settings changed outside Soldeck: plain field names and a way to act on it, not a dead end.
    expect(screen.getByText("Settings in Google Cloud differ from Soldeck's")).toBeTruthy();
    expect(screen.getByText('CPU', { selector: 'span' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Review outside changes on the project Map' }).getAttribute('href'))
      .toBe('/projects/tgt-1?tab=map&view=changes&env=env-1');
    // Authenticated: a plain browser visit gets a 403, so the page gives the proxy command.
    const proxy = screen.getByTestId('service-proxy');
    expect(proxy.textContent).toMatch(/403 Forbidden/);
    expect(proxy.textContent).toMatch(/gcloud run services proxy checkout-api --region=europe-west1 --project=/);
    expect(within(proxy).getByRole('button', { name: 'Copy proxy command' })).toBeTruthy();
    expect(screen.getByText('NODE_ENV')).toBeTruthy();
    expect(screen.getByText(/db-url@3/)).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: /Deployments/i }));
    await waitFor(() => {
      const deployLink = screen.getByRole('link', { name: /abcdef1/i });
      expect(deployLink.getAttribute('href')).toBe('/projects/tgt-1/environments/env-1?tab=deployments');
    });

    fireEvent.click(screen.getByRole('button', { name: /Load more revisions/i }));
    await waitFor(() => {
      expect(screen.getByText('checkout-api-00001-old')).toBeTruthy();
    });
    expect(screen.getByText('ghcr.io/acme/checkout@sha256:old').getAttribute('title')).toBe('ghcr.io/acme/checkout@sha256:old');
    expect(document.querySelector('[title*="soldeck-ghcr"]')).toBeNull();

    const logButtons = screen.getAllByRole('button', { name: /^Logs$/i });
    fireEvent.click(logButtons[0]);
    await waitFor(() => {
      expect(screen.getByText('Revision-scoped boom')).toBeTruthy();
    });
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('revisionName=checkout-api-00002-new'),
      expect.any(Object),
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Load older logs' }));
    expect(await screen.findByText('Older revision log')).toBeTruthy();
    const logs = fetchMock.mock.calls.map(([url]) => new URL(String(url), 'http://localhost'))
      .filter(url => url.pathname.endsWith('/observability/logs'));
    expect(logs[0].searchParams.get('endTime')).toBe(logs[1].searchParams.get('endTime'));
    expect(logs[1].searchParams.get('pageToken')).toBe('older-logs');
    fireEvent.click(screen.getByRole('button', { name: 'Errors' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('severity=errors'), expect.any(Object)));
    fireEvent.change(screen.getByLabelText('Log time window'), { target: { value: '15m' } });
    await waitFor(() => {
      const url = new URL(String(fetchMock.mock.lastCall?.[0]), 'http://localhost');
      expect(Date.parse(url.searchParams.get('endTime')!) - Date.parse(url.searchParams.get('startTime')!)).toBe(15 * 60_000);
    });
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/observe?'))).toHaveLength(2);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/observe?')).every(([url]) => String(url).includes('includeLogs=false'))).toBe(true);

    expect(await screen.findByRole('cell', { name: '2.50%' })).toBeTruthy();
    expect(screen.getByText('Cloud Monitoring read permission is missing.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Metrics time window'), { target: { value: '6h' } });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/metrics?window=6h'), expect.any(Object)));
  });

  test('renders external service with unknown IAM state and unavailable Cloud Logging banner', async () => {
    vi.stubGlobal('fetch', vi.fn(async input => String(input).includes('/observability/logs')
      ? Response.json({ error: 'Missing Cloud Logging read permission.' }, { status: 403 })
      : Response.json({
      resourceId: 'ext-1',
      resourceType: 'service',
      nativeName: 'legacy-payments',
      region: 'us-central1',
      ownership: 'external',
      liveStatus: 'ready',
      observedAt: '2026-11-28T10:00:00.000Z',
      consoleUrl: 'https://console.cloud.google.com/run/detail/us-central1/legacy-payments/metrics?project=legacy-proj',
      logsUnavailableReason: 'Missing roles/logging.viewer on legacy-proj.',
      serviceOverview: {
        ingress: 'INGRESS_TRAFFIC_INTERNAL_ONLY',
        authentication: {
          state: 'unknown',
          detail: 'Could not inspect Cloud Run IAM policy (missing run.services.getIamPolicy permission).',
        },
        conditions: [],
        desiredTraffic: [],
        effectiveTraffic: [],
      },
      revisionsOrExecutions: [],
      logs: [],
    })));

    render(
      <ServiceDetail
        origin="external"
        resourceId="ext-1"
        serviceName="legacy-payments"
        region="us-central1"
        lastKnownStatus="ready"
        consoleUrl="https://console.cloud.google.com/run/detail/us-central1/legacy-payments/metrics?project=legacy-proj"
        provisioned={true}
        disconnected={false}
        observeBaseUrl="/api/external-resources/ext-1/observe"
        target={{ id: 'tgt-2', projectId: 'legacy-proj', displayName: 'Legacy' }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('Existing in GCP: Cloud Run Service')).toBeTruthy();
    });
    expect(screen.getByText('Access unknown')).toBeTruthy();
    // Plain words instead of "Structural edits are blocked".
    expect(screen.getByText(/Soldeck can't change its configuration/)).toBeTruthy();
    expect(screen.getByText('Internal only')).toBeTruthy();

    fireEvent.click(screen.getByRole('tab', { name: /Logs/i }));
    await waitFor(() => {
      expect(screen.getByText('Cloud Logging unavailable')).toBeTruthy();
    });
    expect(screen.getByText('Missing Cloud Logging read permission.')).toBeTruthy();
  });

  test('shows the configured Public setting and flags a missing allUsers grant as drift', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/deployments')) return Response.json({ deployments: [], sources: [] });
      if (url.includes('/observability')) return Response.json({ requestStatus: 'no_data', latencyStatus: 'no_data', revisions: [], entries: [] });
      return Response.json({
        resourceId: 'svc-pub', resourceType: 'service', nativeName: 'site', region: 'us-central1', ownership: 'managed',
        liveStatus: 'ready', observedAt: '2026-12-01T10:00:00.000Z',
        serviceOverview: {
          ingress: 'INGRESS_TRAFFIC_ALL',
          authentication: { state: 'unknown', evidence: 'direct_service_policy', allUsersInvoker: false, detail: 'No direct grant.' },
          conditions: [], desiredTraffic: [], effectiveTraffic: [],
        },
        revisionsOrExecutions: [], logs: [],
      });
    }));
    const spec = { name: 'site', port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 3, ingress: 'public', allowUnauthenticated: true };
    render(
      <ServiceDetail
        origin="managed"
        resourceId="svc-pub"
        serviceName="site"
        region="us-central1"
        lastKnownStatus="healthy"
        consoleUrl="https://console.cloud.google.com/run/detail/us-central1/site"
        provisioned={true}
        disconnected={false}
        observeBaseUrl="/api/environments/env-1/observe?resourceId=svc-pub"
        target={{ id: 'tgt-1', projectId: 'demo-proj', displayName: 'Demo' }}
        environment={{ id: 'env-1', name: 'default', protectionTier: 'standard', applicationName: 'demo-proj' }}
        managedSpec={spec}
        appliedSpec={spec}
      />,
    );
    const configured = await screen.findByTestId('configured-exposure');
    expect(within(configured).getByText('Public')).toBeTruthy();
    expect(configured.textContent).toMatch(/Reachable by anyone on the internet, without signing in/);
    await waitFor(() => expect(screen.getByText("Settings in Google Cloud differ from Soldeck's")).toBeTruthy());
    const row = screen.getByText('Public access', { selector: 'span' }).closest('li')!;
    expect(row.textContent).toBe('Public access: Soldeck has Anyone on the internet (allUsers), Google Cloud is running Sign-in required');
    // Public by Soldeck's setting and Cloud Run's answer unknown: no proxy command.
    expect(screen.queryByTestId('service-proxy')).toBeNull();
  });

  test('keeps revision pagination independent from a failed log filter', async () => {
    let resolvePage2!: (res: Response) => void;
    let page2Signal: AbortSignal | undefined;
    let failRevisionLogs = false;

    const basePayload = (overrides: Record<string, unknown> = {}) => ({
      resourceId: 'svc-race',
      resourceType: 'service',
      nativeName: 'api-race',
      region: 'europe-west1',
      ownership: 'managed',
      liveStatus: 'ready',
      observedAt: '2026-11-28T10:00:00.000Z',
      consoleUrl: 'https://console.cloud.google.com/run/detail/europe-west1/api-race/metrics?project=demo-proj',
      serviceOverview: {
        ingress: 'INGRESS_TRAFFIC_ALL',
        authentication: { state: 'authentication_required', detail: 'IAM required.' },
        conditions: [],
        desiredTraffic: [],
        effectiveTraffic: [],
      },
      revisionsOrExecutions: [
        { id: 'api-race-00002', label: 'api-race-00002', status: 'ready', createdAt: '2026-11-28T09:00:00.000Z', trafficPercent: 100 },
      ],
      revisionsNextPageToken: 'page-2',
      logs: [{ timestamp: '2026-11-28T09:59:00.000Z', severity: 'INFO', message: 'Unfiltered all-revisions log' }],
      ...overrides,
    });

    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('revisionsPageToken=page-2')) {
        page2Signal = init?.signal ?? undefined;
        return new Promise<Response>(resolve => { resolvePage2 = resolve; });
      }
      if (url.includes('revisionName=api-race-00002') && failRevisionLogs) {
        return Promise.resolve(new Response(JSON.stringify({ error: 'Upstream logging timeout' }), {
          status: 502, headers: { 'content-type': 'application/json' },
        }));
      }
      return Promise.resolve(new Response(JSON.stringify(basePayload({ revisionsNextPageToken: 'page-2' })), {
        status: 200, headers: { 'content-type': 'application/json' },
      }));
    }));

    render(
      <ServiceDetail
        origin="managed"
        resourceId="svc-race"
        serviceName="api-race"
        region="europe-west1"
        lastKnownStatus="healthy"
        consoleUrl="https://console.cloud.google.com/run/detail/europe-west1/api-race/metrics?project=demo-proj"
        provisioned={true}
        disconnected={false}
        observeBaseUrl="/api/environments/env-1/observe?resourceId=svc-race"
        target={{ id: 'tgt-1', projectId: 'demo-proj', displayName: 'Demo' }}
        environment={{ id: 'env-1', name: 'default', protectionTier: 'standard', applicationName: 'demo-proj' }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole('tab', { name: /Deployments/i })).toBeTruthy();
    });

    // Keep the revision list request active when opening revision logs.
    fireEvent.click(screen.getByRole('tab', { name: /Deployments/i }));
    fireEvent.click(screen.getByRole('button', { name: /Load more revisions/i }));
    expect(page2Signal?.aborted).toBe(false);

    failRevisionLogs = true;
    fireEvent.click(screen.getByRole('button', { name: /^Logs$/i }));

    expect(page2Signal?.aborted).toBe(false);
    resolvePage2(new Response(JSON.stringify(basePayload({
      revisionsOrExecutions: [
        { id: 'api-race-00001-stale', label: 'api-race-00001-stale', status: 'ready', createdAt: '2026-11-27T09:00:00.000Z' },
      ],
      revisionsNextPageToken: undefined,
    })), { status: 200, headers: { 'content-type': 'application/json' } }));

    await waitFor(() => {
      expect(screen.getByText(/Cloud Logging unavailable/i)).toBeTruthy();
    });
    // Must NOT display the previous unfiltered log, "No logs returned", or false 0 severity counts.
    expect(screen.queryByText('Unfiltered all-revisions log')).toBeNull();
    expect(screen.queryByText('No logs returned')).toBeNull();
    expect(screen.getByRole('button', { name: 'All' }).textContent).toBe('All');
    expect(screen.getByRole('button', { name: 'Errors' }).textContent).toBe('Errors');

    fireEvent.click(screen.getByRole('tab', { name: /Deployments/i }));
    expect(await screen.findByText('api-race-00001-stale')).toBeTruthy();
  });
});

test('shows a healthy submitted Cloud Build as in progress until the worker reports a recovery error', async () => {
  let errorMessage: string | null = null;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    if (String(input).includes('/deployments')) return Response.json({
      sources: [], deployments: [{ id: 'deployment-1', status: 'building', buildSubmitted: true, errorMessage }],
    });
    if (String(input).includes('/traffic-controls')) return Response.json({
      control: { autoPromotePaused: false }, activeOperations: [], protectedEnvironmentName: 'production',
    });
    return Response.json({ resourceId: 'svc-1', resourceType: 'service', ownership: 'managed', nativeName: 'checkout-api',
      region: 'europe-west1', liveStatus: 'ready', observedAt: '2026-11-28T10:01:00Z', logs: [], revisionsOrExecutions: [] });
  }));
  render(<ServiceDetail origin="managed" resourceId="svc-1" serviceName="checkout-api" region="europe-west1"
    lastKnownStatus="healthy" consoleUrl="https://console.cloud.google.com" provisioned disconnected={false}
    observeBaseUrl="/api/observe" target={{ id: 'target', projectId: 'demo-project', displayName: 'Demo' }}
    environment={{ id: 'env-1', name: 'production', protectionTier: 'protected', applicationName: 'Checkout' }}
 />);
  expect(await screen.findByText('Deployment building.')).toBeTruthy();
  expect(screen.queryByText('Cloud Build awaiting recovery')).toBeNull();

  errorMessage = 'Cloud Build submission outcome is unknown.';
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  expect(await screen.findByText('Cloud Build awaiting recovery')).toBeTruthy();
});

test('stages an image at 0% in a Standard environment without typing the image again', async () => {
  const image = 'us-docker.pkg.dev/cloudrun/container/hello@sha256:' + '9'.repeat(64);
  const submissions: Record<string, unknown>[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'POST') {
      submissions.push(JSON.parse(String(init.body)));
      return Response.json({}, { status: 202 });
    }
    if (url.includes('/traffic-controls')) return Response.json({ control: { autoPromotePaused: false }, activeOperations: [] });
    if (url.includes('/deployments')) return Response.json({ sources: [{}], deployments: [] });
    return Response.json({
      resourceId: 'svc-1', resourceType: 'service', ownership: 'managed', nativeName: 'checkout-api',
      region: 'europe-west1', liveStatus: 'ready', observedAt: '2026-11-28T10:01:00Z', logs: [], revisionsOrExecutions: [],
      serviceOverview: { etag: 'live-etag', effectiveTraffic: [], desiredTraffic: [] },
    });
  }));
  render(<ServiceDetail origin="managed" resourceId="svc-1" serviceName="checkout-api" region="europe-west1"
    lastKnownStatus="healthy" consoleUrl="https://console.cloud.google.com" provisioned disconnected={false}
    observeBaseUrl="/api/observe" target={{ id: 'target', projectId: 'demo-project', displayName: 'Demo' }}
    environment={{ id: 'env-1', name: 'default', protectionTier: 'standard', applicationName: 'Checkout' }}
 />);
  const stage = await screen.findByRole('button', { name: 'Stage image' });
  await waitFor(() => expect(stage).toHaveProperty('disabled', false));
  fireEvent.click(stage);
  fireEvent.change(screen.getByLabelText('Image to deploy'), { target: { value: image } });
  expect(screen.queryByLabelText(/Type the image again/)).toBeNull();
  const confirm = screen.getByRole('button', { name: 'Confirm staging' });
  await waitFor(() => expect(confirm).toHaveProperty('disabled', false));
  fireEvent.click(confirm);
  await waitFor(() => expect(submissions[0]).toEqual({
    action: 'stage_image', managedResourceId: 'svc-1', image, confirmationText: image,
  }));
});

test('confirms a protected image candidate and offers promotion and exact baseline restore', async () => {
  const revision = 'checkout-api-candidate';
  const baseline = [{ type: 'revision', revision: 'checkout-api-old', percent: 100, tag: 'prod' }];
  const deploymentId = '77eb2cf2-d2b6-4215-ad16-f9ef9f64e05e';
  let tagged = false;
  const image = 'us-docker.pkg.dev/cloudrun/container/hello@sha256:' + '9'.repeat(64);
  const submissions: unknown[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'POST') {
      const submission = JSON.parse(String(init.body));
      submissions.push(submission);
      if (submission.action === 'candidate_health_tag') {
        tagged = true;
        return Response.json({ status: 'succeeded' }, { status: 202 });
      }
      if (submission.action === 'candidate_health') return Response.json({
        deploymentId, revision, path: '/ready', checkedAt: '2026-11-28T10:01:00Z',
        status: 'healthy', httpStatus: 204, detail: 'Verified HTTP response.',
      });
      return Response.json({}, { status: 202 });
    }
    if (url.includes('/traffic-controls')) return Response.json({
      control: { autoPromotePaused: false }, activeOperations: [], protectedEnvironmentName: 'production',
    });
    if (url.includes('/deployments')) return Response.json({
      sources: [{}],
      deployments: [{ id: deploymentId, mode: 'automatic', rolloutOutcome: 'staged', rolloutReason: 'promotion_paused', status: 'succeeded', commitSha: '', actor: 'operator',
        revisionName: revision, baselineTraffic: baseline, completedAt: '2026-11-28T10:01:00Z' }],
    });
    const allocations = tagged ? [...baseline,
      { type: 'revision', revision, percent: 0, tag: 'sd-health-77eb2cf2d2b6' }] : baseline;
    return Response.json({
      resourceId: 'svc-1', resourceType: 'service', ownership: 'managed', nativeName: 'checkout-api',
      region: 'europe-west1', liveStatus: 'ready', observedAt: '2026-11-28T10:01:00Z', logs: [],
      revisionsOrExecutions: [{ id: revision, label: revision, status: 'ready', trafficPercent: 0 }],
      serviceOverview: { etag: 'live-etag', effectiveTraffic: allocations, desiredTraffic: allocations },
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  render(<ServiceDetail origin="managed" resourceId="svc-1" serviceName="checkout-api" region="europe-west1"
    lastKnownStatus="healthy" consoleUrl="https://console.cloud.google.com" provisioned disconnected={false}
    observeBaseUrl="/api/observe" target={{ id: 'target', projectId: 'demo-project', displayName: 'Demo' }}
    environment={{ id: 'env-1', name: 'production', protectionTier: 'protected', applicationName: 'Checkout' }}
 />);
  const stage = await screen.findByRole('button', { name: 'Stage image' });
  await waitFor(() => expect(stage).toHaveProperty('disabled', false));
  fireEvent.click(stage);
  fireEvent.change(screen.getByLabelText('Image to deploy'), { target: { value: image } });
  const confirm = screen.getByRole('button', { name: 'Confirm staging' });
  expect(confirm).toHaveProperty('disabled', true);
  fireEvent.change(screen.getByLabelText('Enter the exact Environment name, production'), { target: { value: 'production' } });
  fireEvent.click(confirm);
  await waitFor(() => expect(submissions[0]).toEqual({
    action: 'stage_image', managedResourceId: 'svc-1', image, confirmationText: 'production',
  }));

  fireEvent.click(screen.getByRole('tab', { name: /Deployments/i }));
  const promote = await screen.findByRole('button', { name: 'Promote to 100%' });
  await waitFor(() => expect(promote).toHaveProperty('disabled', false));
  fireEvent.click(promote);
  fireEvent.click(screen.getByRole('button', { name: 'Confirm promotion' }));
  await waitFor(() => expect(submissions[1]).toMatchObject({
    operationType: 'service_traffic_update', desiredTraffic: [{ type: 'revision', revision, percent: 100 }],
    expectedTraffic: baseline, expectedEtag: 'live-etag',
  }));
  const restore = screen.getByRole('button', { name: 'Restore deployment baseline' });
  await waitFor(() => expect(restore).toHaveProperty('disabled', false));
  fireEvent.click(restore);
  fireEvent.click(screen.getByRole('button', { name: 'Confirm restore' }));
  await waitFor(() => expect(submissions[2]).toMatchObject({
    operationType: 'service_rollback', mode: 'restore_deployment_baseline', deploymentId, expectedTraffic: baseline,
  }));
  expect(screen.getByText(/Automatic promotion is paused/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Application health check' }));
  fireEvent.click(screen.getByRole('button', { name: 'Request testing tag' }));
  await waitFor(() => expect(submissions[3]).toMatchObject({
    action: 'candidate_health_tag', enabled: true, deploymentId, expectedTraffic: baseline, expectedEtag: 'live-etag',
  }));
  const path = await screen.findByLabelText('Health check path');
  fireEvent.change(path, { target: { value: '/ready' } });
  fireEvent.click(screen.getByRole('button', { name: 'Check candidate' }));
  await waitFor(() => expect(submissions[4]).toMatchObject({ action: 'candidate_health', deploymentId, path: '/ready' }));
  expect(await screen.findByText(/Verified HTTP response/)).toBeTruthy();
});
test('keeps all serving revisions and retained pages while treating equivalent traffic maps as equal', async () => {
  let refreshed = false;
  const displaced = 'checkout-api-00002-displaced';
  const primary = 'checkout-api-00003-primary';
  const servingOlder = 'checkout-api-00002-serving';
  const retained = 'checkout-api-00001-retained';
  const fromPage = (id: string) => ({ id, label: id, status: 'ready', createdAt: '2026-11-28T09:00:00Z' });
  const tagged = { type: 'revision', revision: servingOlder, tag: 'canary', percent: 20 };
  const pinnedOlder = { type: 'revision', revision: servingOlder, percent: 10 };
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/traffic-controls')) return Response.json({
      control: { autoPromotePaused: false }, activeOperations: [], recentOperations: [],
    });
    if (url.includes('revisionsPageToken=earlier')) {
      return Response.json({ revisionsOrExecutions: [fromPage(retained)], logs: [] });
    }
    return Response.json({
      resourceId: 'svc-1', resourceType: 'service', ownership: 'managed', nativeName: 'checkout-api',
      region: 'europe-west1', liveStatus: 'ready', observedAt: '2026-11-28T10:01:00Z', logs: [],
      revisionsOrExecutions: [fromPage(primary), fromPage(refreshed ? 'checkout-api-new' : displaced)], revisionsNextPageToken: 'earlier',
      serviceOverview: {
        etag: 'live-etag',
        latestReadyRevision: `projects/demo/locations/europe-west1/services/checkout-api/revisions/${primary}`,
        desiredTraffic: [tagged, { type: 'latest', percent: 70 }, pinnedOlder],
        effectiveTraffic: [{ type: 'revision', revision: primary, percent: 70 }, pinnedOlder, tagged,
          { type: 'revision', revision: retained, percent: 0 }],
      },
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  render(<ServiceDetail origin="managed" resourceId="svc-1" serviceName="checkout-api" region="europe-west1"
    lastKnownStatus="ready" consoleUrl="https://console.cloud.google.com" provisioned disconnected={false}
    observeBaseUrl="/api/observe" target={{ id: 'target', projectId: 'demo-project', displayName: 'Demo' }}
 />);

  const edit = await screen.findByRole('button', { name: 'Edit traffic split' });
  await waitFor(() => expect(edit).toHaveProperty('disabled', false));
  expect(screen.queryByText('Desired differs from effective')).toBeNull();
  fireEvent.click(edit);
  expect(screen.getByLabelText(`Traffic percentage for ${servingOlder}`)).toHaveProperty('value', '30');
  expect(screen.getByLabelText(`Traffic percentage for ${primary}`)).toHaveProperty('value', '70');
  fireEvent.click(screen.getByRole('tab', { name: /Deployments/i }));

  expect(screen.getByText(servingOlder)).toBeTruthy();
  expect(screen.getByText('30% traffic')).toBeTruthy();
  expect(screen.getByText('canary')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Load more revisions' }));
  expect(await screen.findByText(retained)).toBeTruthy();

  refreshed = true;
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh' })).toHaveProperty('disabled', false));
  expect(await screen.findByText('checkout-api-new')).toBeTruthy();
  expect(screen.getByText(displaced)).toBeTruthy();
  expect(screen.getByText(retained)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Load more revisions' })).toBeNull();
});

test('polls deployment history only while it is active and visible, and supports manual refresh when idle', async () => {
  vi.useFakeTimers();
  let deploymentReads = 0;
  let status = 'succeeded';
  const fetchMock = vi.fn(async (request: RequestInfo | URL) => {
    const url = String(request);
    if (url.includes('/deployments')) {
      deploymentReads += 1;
      return Response.json({ deployments: [{ id: 'dep-1', status,
        completedAt: status === 'succeeded' ? '2026-11-28T10:01:00Z' : null }], sources: [] });
    }
    if (url.includes('/traffic-controls')) return Response.json({ activeOperations: [] });
    if (url.includes('/observability/metrics')) return Response.json({
      requestStatus: 'no_data', latencyStatus: 'no_data', revisions: [],
    });
    return Response.json({ resourceId: 'svc-1', resourceType: 'service', ownership: 'managed',
      nativeName: 'test', liveStatus: 'ready', observedAt: '2026-11-28T10:01:00Z',
      revisionsOrExecutions: [], serviceOverview: { etag: 'check', desiredTraffic: [], effectiveTraffic: [] } });
  });
  vi.stubGlobal('fetch', fetchMock);
  try {
    await act(async () => {
      render(<ServiceDetail origin="managed" resourceId="svc-1" serviceName="test" region="europe-west1"
        lastKnownStatus="healthy" consoleUrl="https://console.cloud.google.com" provisioned disconnected={false}
        observeBaseUrl="/api/observe" target={{ id: 'target', projectId: 'demo-project', displayName: 'Demo' }}
        environment={{ id: 'env-1', name: 'test', protectionTier: 'standard', applicationName: 'Checkout' }}
 />);
    });
    expect(deploymentReads).toBe(1);
    await act(async () => vi.advanceTimersByTimeAsync(6_000));
    expect(deploymentReads).toBe(1);

    status = 'building';
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Refresh' })); });
    expect(deploymentReads).toBe(2);
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(deploymentReads).toBe(3);

    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    await act(async () => vi.advanceTimersByTimeAsync(6_000));
    expect(deploymentReads).toBe(3);
    visibility.mockReturnValue('visible');
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(deploymentReads).toBe(4);

    await act(async () => { fireEvent.click(screen.getByRole('tab', { name: 'Logs & Metrics' })); });
    await act(async () => vi.advanceTimersByTimeAsync(6_000));
    expect(deploymentReads).toBe(4);
    // The header Refresh is the only Refresh on the page.
    expect(screen.queryByRole('button', { name: 'Refresh deployments' })).toBeNull();
    expect(screen.getAllByRole('button', { name: /^Refresh/ })).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

test('maps legacy metrics/logs tab aliases, renders Settings Edit/Delete links, and keeps actions read-only without run.services.update', async () => {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/traffic-controls')) return Response.json({
      control: { autoPromotePaused: false, externalWritesEnabled: false }, activeOperations: [], recentOperations: [],
    });
    if (url.includes('/observability/metrics')) return Response.json({
      requestStatus: 'no_data', latencyStatus: 'no_data', revisions: [],
    });
    if (url.includes('/observability/logs')) return Response.json({ entries: [] });
    if (url.includes('/deployments')) return Response.json({ deployments: [], sources: [] });
    if (url.includes('/domains')) return Response.json({
      observedAt: '2026-12-02T16:00:00.000Z', complete: true, mappings: [],
      capability: { supported: true, canMutate: false, reason: 'Domain mappings are not available in this region.', protectedEnvironmentName: null },
    });
    if (url.includes('/access')) return accessAnswer('demo-proj', WITHOUT_SERVICE_UPDATE);
    return Response.json({
      resourceId: 'svc-1', resourceType: 'service', ownership: 'managed', nativeName: 'checkout-api',
      region: 'europe-west1', liveStatus: 'ready', observedAt: '2026-11-28T10:01:00Z', logs: [],
      revisionsOrExecutions: [],
      serviceOverview: { etag: 'etag-1', desiredTraffic: [], effectiveTraffic: [] },
    });
  }));

  render(
    <ServiceDetail
      origin="managed"
      resourceId="svc-1"
      serviceName="checkout-api"
      region="europe-west1"
      lastKnownStatus="healthy"
      consoleUrl="https://console.cloud.google.com"
      provisioned
      disconnected={false}
      observeBaseUrl="/api/observe"
      target={{ id: 'tgt-1', projectId: 'demo-proj', displayName: 'Demo' }}
      environment={{ id: 'env-1', name: 'staging', protectionTier: 'standard' }}
      initialTab="logs"
    />,
  );

  // `?tab=logs` resolves to Logs & Metrics.
  expect(screen.getByRole('tab', { name: 'Logs & Metrics' }).getAttribute('aria-selected')).toBe('true');
  expect(await screen.findByRole('heading', { name: 'Metrics' })).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'Logs' })).toBeTruthy();

  // Without run.services.update, Overview keeps mutating actions disabled with Google's permission
  // as the reason, instead of hiding them.
  fireEvent.click(screen.getByRole('tab', { name: 'Overview' }));
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Stage image' }).title).toBe(NO_UPDATE_REASON));
  const stageImage = screen.getByRole<HTMLButtonElement>('button', { name: 'Stage image' });
  expect(stageImage.disabled).toBe(true);
  expect(screen.getAllByText(NO_UPDATE_REASON, { selector: 'p' }).length).toBeGreaterThan(0);
  expect(screen.queryByRole('button', { name: 'Stage from Git' })).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>('button', { name: /Edit traffic split/ }).disabled).toBe(true);

  // Settings has Edit configuration & Danger zone Delete links.
  fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
  expect(screen.getByRole('link', { name: /Edit configuration/ }).getAttribute('href'))
    .toBe('/projects/tgt-1/environments/env-1?tab=resources&kind=service&resource=svc-1&action=edit');
  expect(screen.getByRole('link', { name: 'Delete service…' }).getAttribute('href'))
    .toBe('/projects/tgt-1/environments/env-1?tab=resources&kind=service&resource=svc-1&action=delete');
});

describe('Service header Deploy', () => {
  /** `granted` undefined: Soldeck could not check the Google account (the access request fails). */
  function stubServiceFetch(granted?: readonly string[]) {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/access')) {
        return granted ? accessAnswer('demo-project', granted) : Response.json({ error: 'Google Cloud could not be reached.' }, { status: 502 });
      }
      if (url.includes('/traffic-controls')) return Response.json({
        control: { autoPromotePaused: false, externalWritesEnabled: false }, activeOperations: [], recentOperations: [],
      });
      if (url.includes('/observability/metrics')) return Response.json({ requestStatus: 'no_data', latencyStatus: 'no_data', revisions: [] });
      if (url.includes('/observability/logs')) return Response.json({ entries: [] });
      if (url.includes('/deployments')) return Response.json({ deployments: [], sources: [] });
      if (url.includes('/domains')) return Response.json({
        observedAt: '2026-12-02T16:00:00.000Z', complete: true, mappings: [],
        capability: { supported: true, canMutate: false, reason: 'No.', protectedEnvironmentName: null },
      });
      return Response.json({
        resourceId: 'svc-1', resourceType: 'service', ownership: 'managed', nativeName: 'checkout-api',
        region: 'europe-west1', liveStatus: 'ready', observedAt: '2026-11-28T10:01:00Z', logs: [],
        revisionsOrExecutions: [], serviceOverview: { etag: 'etag-1', desiredTraffic: [], effectiveTraffic: [] },
      });
    }));
  }

  function renderService(props: { protectionTier?: 'standard' | 'protected'; origin?: 'managed' | 'external'; disconnected?: boolean }) {
    return render(
      <ServiceDetail
        origin={props.origin ?? 'managed'}
        resourceId="svc-1"
        serviceName="checkout-api"
        region="europe-west1"
        lastKnownStatus="healthy"
        consoleUrl="https://console.cloud.google.com"
        provisioned
        disconnected={props.disconnected ?? false}
        observeBaseUrl="/api/observe"
        target={{ id: 'target', projectId: 'demo-project', displayName: 'Demo' }}
        environment={props.origin === 'external' ? undefined : { id: 'env-1', name: 'staging', protectionTier: props.protectionTier ?? 'standard' }}
      />,
    );
  }

  test('opens the Deploy flow with this service preselected', async () => {
    stubServiceFetch(ALL_CHECKED_PERMISSIONS);
    renderService({});
    await waitFor(() => {
      const deploy = within(screen.getByRole('banner')).getByRole('link', { name: 'Deploy' });
      expect(deploy.getAttribute('href')).toBe('/projects/target/environments/env-1/deploy?source=image&service=svc-1');
    });
  });

  test('a Protected environment does not block deploying: the stage buttons stay enabled', async () => {
    stubServiceFetch(ALL_CHECKED_PERMISSIONS);
    renderService({ protectionTier: 'protected' });
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Stage image' }).disabled).toBe(false));
    expect(within(screen.getByRole('banner')).getByRole('link', { name: 'Deploy' })).toBeTruthy();
  });

  test('stays enabled when Soldeck could not check the Google account (Google decides when it runs)', async () => {
    stubServiceFetch(undefined);
    renderService({});
    await waitFor(() => expect(within(screen.getByRole('banner')).getByRole('link', { name: 'Deploy' })).toBeTruthy());
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Stage image' }).disabled).toBe(false);
    expect(screen.queryByText(/Your Google account doesn't have/)).toBeNull();
  });

  test.each([
    [{}, WITHOUT_SERVICE_UPDATE, NO_UPDATE_REASON],
    [{ protectionTier: 'protected' as const }, WITHOUT_SERVICE_UPDATE, NO_UPDATE_REASON],
    [{ origin: 'external' as const }, ALL_CHECKED_PERMISSIONS, 'Existing in GCP. Soldeck deploys only to services it created, so deploy to this one from GCP.'],
    [{ disconnected: true }, ALL_CHECKED_PERMISSIONS, 'Reconnect this GCP project from Projects to deploy a Service.'],
  ])('is disabled with the reason when not allowed (%o)', async (props, granted, reason) => {
    stubServiceFetch(granted);
    renderService(props);
    await waitFor(() => {
      const deploy = within(screen.getByRole('banner')).getByRole<HTMLButtonElement>('button', { name: 'Deploy' });
      expect(deploy.parentElement?.getAttribute('title')).toBe(reason);
    });
    const deploy = within(screen.getByRole('banner')).getByRole<HTMLButtonElement>('button', { name: 'Deploy' });
    expect(deploy.disabled).toBe(true);
    const describedBy = deploy.getAttribute('aria-describedby');
    expect(describedBy && document.getElementById(describedBy)?.textContent).toBe(reason);
  });
});

describe('Delete service… in the header menu', () => {
  test('a Service Soldeck did not create: the menu item opens the deletion dialog', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/access')) return accessAnswer('demo-project', ALL_CHECKED_PERMISSIONS);
      if (url.endsWith('/api/external-resources/svc-1/delete')) return Response.json({
        resource: { id: 'svc-1', resourceType: 'service', nativeName: 'checkout-api' },
        permission: 'run.services.delete', warnings: [], blocker: null,
      });
      if (url.includes('/traffic-controls')) return Response.json({
        control: { autoPromotePaused: false, externalWritesEnabled: false }, activeOperations: [], recentOperations: [],
      });
      if (url.includes('/observability/metrics')) return Response.json({ requestStatus: 'no_data', latencyStatus: 'no_data', revisions: [] });
      if (url.includes('/observability/logs')) return Response.json({ entries: [] });
      if (url.includes('/deployments')) return Response.json({ deployments: [], sources: [] });
      return Response.json({
        resourceId: 'svc-1', resourceType: 'service', ownership: 'external', nativeName: 'checkout-api',
        region: 'europe-west1', liveStatus: 'ready', observedAt: '2026-11-28T10:01:00Z', logs: [],
        revisionsOrExecutions: [], serviceOverview: { etag: 'etag-1', desiredTraffic: [], effectiveTraffic: [] },
      });
    }));
    render(
      <ServiceDetail
        origin="external" resourceId="svc-1" serviceName="checkout-api" region="europe-west1"
        lastKnownStatus="healthy" consoleUrl="https://console.cloud.google.com" provisioned disconnected={false}
        observeBaseUrl="/api/observe" target={{ id: 'target', projectId: 'demo-project', displayName: 'Demo' }}
      />,
    );
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^More actions for / }));
    });
    const menu = await screen.findByRole('menu');
    await act(async () => {
      fireEvent.click(within(menu).getByRole('menuitem', { name: 'Delete service…' }));
    });
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByLabelText('Type checkout-api to confirm')).toBeTruthy();
    expect(dialog.textContent).toContain('This cannot be undone.');
  });
});

describe('ServiceGitDeployment branch-poll diagnostics', () => {
  const basePollProps = {
    url: '/api/environments/env/deployments?managedResourceId=svc',
    resourceId: 'svc',
    permissionReason: null,
    protectedName: null,
    promotionPaused: false,
    migrationJobs: [],
    trafficPercent: () => 0,
    onSaved: vi.fn(),
    onRevisions: vi.fn(),
  };

  function pollSource(lastBranchPoll: GitBranchPoll): GitDeploymentSourceSummary {
    return {
      authorized: true,
      config: {
        sourceType: 'git_cloud_build',
        repo: 'octocat/build',
        branch: 'main',
        buildStrategy: 'dockerfile',
        githubInstallationId: '42',
        githubRepositoryId: '51',
        automaticDeploy: true,
        pushDetection: 'poll',
      },
      lastBranchPoll,
    };
  }

  test('renders a normalized legacy succeeded poll without error alerts', () => {
    const sha = 'a'.repeat(40);
    render(<ServiceGitDeployment {...basePollProps} source={pollSource({
      checkedAt: '2026-12-02T10:00:00.000Z',
      commitSha: sha,
      attemptedAt: '2026-12-02T10:00:00.000Z',
      status: 'succeeded',
      errorCode: null,
      errorMessage: null,
      retryAt: null,
    })} />);

    expect(screen.getByText('Last branch check')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'a'.repeat(12) }).getAttribute('href')).toBe(`https://github.com/octocat/build/commit/${sha}`);
    expect(screen.queryByText(/Branch polling access denied|Branch polling rate limited|Branch polling failed/)).toBeNull();
  });

  test('renders access-denied failure when there has been no previous successful check', () => {
    render(<ServiceGitDeployment {...basePollProps} source={pollSource({
      attemptedAt: '2026-12-02T10:05:00.000Z',
      status: 'failed',
      errorCode: 'access_denied',
      errorMessage: 'GitHub denied access to the selected installation, repository or branch.',
      retryAt: '2026-12-02T10:10:00.000Z',
    })} />);

    expect(screen.getByText('Branch polling access denied')).toBeTruthy();
    expect(screen.getByText('GitHub denied access to the selected installation, repository or branch.')).toBeTruthy();
    expect(screen.getByText('Last attempt')).toBeTruthy();
    expect(screen.getByText(/Next retry/)).toBeTruthy();
    expect(screen.getByText('Last successful branch check')).toBeTruthy();
    expect(screen.getByText('None yet')).toBeTruthy();
    expect(screen.queryByRole('link', { name: /^[a-f0-9]{12}$/ })).toBeNull();
  });

  test('retains and separately labels the last successful check during a poll failure', () => {
    const sha = 'b'.repeat(40);
    render(<ServiceGitDeployment {...basePollProps} source={pollSource({
      checkedAt: '2026-12-02T09:55:00.000Z',
      commitSha: sha,
      attemptedAt: '2026-12-02T10:05:00.000Z',
      status: 'failed',
      errorCode: 'poll_failed',
      errorMessage: 'Could not check the GitHub branch. Soldeck will retry automatically.',
      retryAt: '2026-12-02T10:10:00.000Z',
    })} />);

    expect(screen.getByText('Branch polling failed')).toBeTruthy();
    expect(screen.getByText('Could not check the GitHub branch. Soldeck will retry automatically.')).toBeTruthy();
    expect(screen.getByText('Last successful branch check')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'b'.repeat(12) }).getAttribute('href')).toBe(`https://github.com/octocat/build/commit/${sha}`);
  });

  test('displays rate-limit backoff and next retry while preserving last successful SHA', () => {
    const sha = 'c'.repeat(40);
    render(<ServiceGitDeployment {...basePollProps} source={pollSource({
      checkedAt: '2026-12-02T09:50:00.000Z',
      commitSha: sha,
      attemptedAt: '2026-12-02T10:00:00.000Z',
      status: 'rate_limited',
      errorCode: 'rate_limited',
      errorMessage: 'GitHub rate limit reached. Branch polling will retry after the backoff window.',
      retryAt: '2026-12-02T10:15:00.000Z',
    })} />);

    expect(screen.getByText('Branch polling rate limited')).toBeTruthy();
    expect(screen.getByText('GitHub rate limit reached. Branch polling will retry after the backoff window.')).toBeTruthy();
    expect(screen.getByText('Last attempt')).toBeTruthy();
    expect(screen.getByText(/Next retry/)).toBeTruthy();
    expect(screen.getByText('Last successful branch check')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'c'.repeat(12) })).toBeTruthy();
  });
});

describe('the runtime panel says which image serves', () => {
  const index = 'sha256:6784fb0834aa7dbbe12e3d7471e69c290df3e6ba810dc38b34ae33d3c1c05f7d';
  const amd64 = 'sha256:fafd5f55296511cd0f1c991efa0cb85f323449bf643f3b6d760c6542f020d6e5';
  const index128 = 'sha256:146adea4768b83c607d0bdfa4188464e3da6e0a3ad4475db1d1d8f64f27c29cc';
  const deployments = [
    { revisionName: 'web-new', image: `docker.io/library/nginx@${index128}`, imageReference: 'docker.io/library/nginx:1.28' },
    { revisionName: 'web-old', image: `docker.io/library/nginx@${index}`, imageReference: 'docker.io/library/nginx:1.27' },
  ];
  test('after a rollback the older revision serves: both the serving image and the newest revision\'s are named', async () => {
    const { imageFacts } = await import('../apps/web/src/components/services/service-runtime-panel');
    // As measured: the service names the newest template image; the serving revision reports the mirror.
    const facts = imageFacts({ image: `docker.io/library/nginx@${index128}`, latestReadyRevision: 'web-new' },
      [{ id: 'web-new', trafficPercent: 0, image: 'mirror.gcr.io/library/nginx@sha256:' + '0'.repeat(64) },
        { id: 'web-old', trafficPercent: 100, image: `mirror.gcr.io/library/nginx@${amd64}` }], deployments);
    expect(facts).toEqual([
      ['Serving now', 'web-old (100%): nginx:1.27 (sha256:6784fb0834aa…)'],
      ['Image of the newest revision (no traffic unless listed above)', 'nginx:1.28 (sha256:146adea4768b…)'],
    ]);
  });

  test('when the newest revision serves everything, one image as before', async () => {
    const { imageFacts } = await import('../apps/web/src/components/services/service-runtime-panel');
    expect(imageFacts({ image: `docker.io/library/nginx@${index128}`, latestReadyRevision: 'projects/p/locations/r/services/web/revisions/web-new' },
      [{ id: 'web-new', trafficPercent: 100 }], deployments)).toEqual([['Container image', 'nginx:1.28 (sha256:146adea4768b…)']]);
  });
});

describe('the Service URL with "Also hide project IDs" on', () => {
  test('hides the project part of the run.app host, keeps the service name and region, and still links to the address', async () => {
    const address = 'https://checkout-api-123456789012.europe-west1.run.app';
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/access')) return accessAnswer('demo-project', ALL_CHECKED_PERMISSIONS);
      if (url.includes('/traffic-controls')) return Response.json({
        control: { autoPromotePaused: false, externalWritesEnabled: false }, activeOperations: [], recentOperations: [],
      });
      if (url.includes('/observability/metrics')) return Response.json({ requestStatus: 'no_data', latencyStatus: 'no_data', revisions: [] });
      if (url.includes('/observability/logs')) return Response.json({ entries: [] });
      if (url.includes('/deployments')) return Response.json({ deployments: [], sources: [] });
      if (url.includes('/domains')) return Response.json({
        observedAt: '2026-12-02T16:00:00.000Z', complete: true, mappings: [],
        capability: { supported: true, canMutate: false, reason: 'No.', protectedEnvironmentName: null },
      });
      return Response.json({
        resourceId: 'svc-1', resourceType: 'service', ownership: 'managed', nativeName: 'checkout-api',
        region: 'europe-west1', liveStatus: 'ready', observedAt: '2026-11-28T10:01:00Z', logs: [], serviceUrl: address,
        revisionsOrExecutions: [], serviceOverview: { etag: 'etag-1', desiredTraffic: [], effectiveTraffic: [] },
      });
    }));
    render(
      <SensitiveProvider initialPreferences={{ hideSensitive: true, hideProjectIds: true }}>
        <ServiceDetail origin="managed" resourceId="svc-1" serviceName="checkout-api" region="europe-west1" lastKnownStatus="healthy"
          consoleUrl="https://console.cloud.google.com" provisioned disconnected={false} observeBaseUrl="/api/observe"
          target={{ id: 'target', projectId: 'demo-project', displayName: 'Demo' }}
          environment={{ id: 'env-1', name: 'staging', protectionTier: 'standard' }} />
      </SensitiveProvider>,
    );
    const link = await waitFor(() => {
      const found = document.querySelector<HTMLAnchorElement>(`a[href="${address}"]`);
      expect(found).toBeTruthy();
      return found!;
    });
    const copy = link.cloneNode(true) as HTMLElement;
    copy.querySelectorAll('[data-sensitive-sizer], [data-sensitive-decoy]').forEach(node => node.remove());
    expect(copy.textContent).toBe('https://checkout-api-.europe-west1.run.app');
  });
});

describe('Service URL when domainsOnly is on', () => {
  test('prefers the first domain for the open link, notes that run.app does not answer from the internet, and reports no ingress drift', async () => {
    const runAppUrl = 'https://checkout-api-xyz.europe-west1.run.app';
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/access')) return accessAnswer('demo-project', ALL_CHECKED_PERMISSIONS);
      if (url.includes('/traffic-controls')) return Response.json({
        control: { autoPromotePaused: false, externalWritesEnabled: false }, activeOperations: [], recentOperations: [],
      });
      if (url.includes('/deployments')) return Response.json({ deployments: [], sources: [] });
      return Response.json({
        resourceId: 'svc-1', resourceType: 'service', ownership: 'managed', nativeName: 'checkout-api',
        region: 'europe-west1', liveStatus: 'ready', observedAt: '2026-12-28T10:00:00.000Z',
        serviceUrl: runAppUrl, logs: [], revisionsOrExecutions: [],
        serviceOverview: {
          uri: runAppUrl,
          ingress: 'INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER',
          authentication: { state: 'anonymous_allowed', allUsersInvoker: true, detail: 'Public.' },
          conditions: [], desiredTraffic: [], effectiveTraffic: [],
        },
      });
    }));
    const spec = {
      name: 'checkout-api', port: 8080, cpuPreset: '1', memoryPreset: '512Mi',
      minInstances: 0, maxInstances: 3, ingress: 'public', allowUnauthenticated: true,
      domains: ['app.example.com', 'www.example.com'], domainsOnly: true,
    };
    render(
      <ServiceDetail
        origin="managed"
        resourceId="svc-1"
        serviceName="checkout-api"
        region="europe-west1"
        lastKnownStatus="healthy"
        consoleUrl="https://console.cloud.google.com"
        provisioned
        disconnected={false}
        observeBaseUrl="/api/observe"
        target={{ id: 'target', projectId: 'demo-project', displayName: 'Demo' }}
        environment={{ id: 'env-1', name: 'default', protectionTier: 'standard' }}
        managedSpec={spec}
        appliedSpec={spec}
      />,
    );
    const link = await waitFor(() => {
      const found = document.querySelector<HTMLAnchorElement>('a[href="https://app.example.com"]');
      expect(found).toBeTruthy();
      return found!;
    });
    expect(link.textContent).toBe('https://app.example.com');
    const note = screen.getByTestId('service-run-app-note');
    expect(note.textContent).toContain(runAppUrl);
    expect(note.textContent).toContain('It does not answer from the internet because this service answers only on its domains.');
    expect(screen.queryByText("Settings in Google Cloud differ from Soldeck's")).toBeNull();
    expect(screen.getByTestId('configured-exposure').textContent)
      .toContain('Answers only on its domains; its run.app address does not answer from the internet.');
  });
});
