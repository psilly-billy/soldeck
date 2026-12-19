// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseApprovedImageDigest } from '../packages/core/src/deployments';

let workspace: Record<string, unknown> = {};
vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({ useWorkspace: () => workspace }));
vi.mock('@/components/services/github-deploy-form', () => ({
  GitHubDeployForm: ({ environmentId, githubSetup, protectedName }: { environmentId: string; githubSetup?: string; protectedName?: string }) => (
    <div data-testid="github-form">{environmentId}:{githubSetup ?? 'none'}:{protectedName ?? 'standard'}</div>
  ),
}));

const { resolvePageAuthMock, loadOptionsMock, pageClientMock } = vi.hoisted(() => ({
  resolvePageAuthMock: vi.fn(), loadOptionsMock: vi.fn(), pageClientMock: vi.fn(),
}));
vi.mock('../apps/web/src/server-auth', () => ({ resolvePageAuth: resolvePageAuthMock }));
vi.mock('../apps/web/src/blueprint-targets', () => ({ loadBlueprintTargetOptions: loadOptionsMock }));
vi.mock('../apps/web/src/app/blueprints/blueprints-client', () => ({
  BlueprintsPageClient: (props: Record<string, unknown>) => { pageClientMock(props); return <div data-testid="blueprints" />; },
}));

import { ContainerImageDeploy } from '../apps/web/src/components/services/container-image-deploy';
import {
  DEFAULT_SERVICE_SIZING, isApprovedImageDigest, serviceNameFromImage,
} from '../apps/web/src/components/services/container-image-deploy-model';
import { DeployFlow } from '../apps/web/src/components/services/deploy-flow';
import { CREATE_DESCRIPTION } from '../apps/web/src/components/workspace/resource-form-model';
import {
  ADOPTED_SERVICE_REASON, EXTERNAL_SERVICE_REASON, deployTargetServices, type DeployTargetService,
} from '../apps/web/src/components/services/deploy-target';
import type { ExternalResource, ManagedResource } from '../packages/core/src/index';
import { DeployButton } from '../apps/web/src/components/workspace/deploy-button';
import { ProjectAccessProvider, resetProjectAccessCache } from '../apps/web/src/components/project-access';
import { accessAnswer, allBut, deniedReason } from './project-access-fixtures';
import { DeploymentsTab } from '../apps/web/src/components/workspace/deployments-tab';
import { GITHUB_APP_GUIDE_PATH, GITHUB_APP_NOT_SET_UP } from '../apps/web/src/components/services/github-app-setup';
import { NEW_SERVICE_DEFAULTS } from '../apps/web/src/components/workspace/service-defaults';
import { DEFAULT_EXPOSURE, exposureFromSpec } from '../apps/web/src/components/services/service-exposure';
import BlueprintsPage from '../apps/web/src/app/blueprints/page';

const IMAGE = `us-central1-docker.pkg.dev/proj/app/web@sha256:${'a'.repeat(64)}`;

interface Call { url: string; method: string; body?: unknown }

const PROMOTED = { id: 'dep-1', status: 'succeeded', revisionName: 'web-00002', rolloutOutcome: 'promoted', rolloutReason: null };

/**
 * Routes the calls of the container-image path. `changes` and `rollout` are returned in order,
 * the last one repeats.
 */
function stubApi({ createStatus = 202, changes = ['applying', 'succeeded'], stage = [202] as number[], changeError, rollout = [
  { id: 'dep-1', status: 'rolling_out' }, PROMOTED,
] as Record<string, unknown>[], stageError = 'The Service has an active Cloud Run update. Try again once it settles.', firstDeployment = [true],
firstImageOutcome = 'waiting' }: {
  createStatus?: number; changes?: string[]; stage?: number[]; changeError?: string; rollout?: Record<string, unknown>[]; stageError?: string;
  /** `firstImage.outcome` of the change once it ended. A change status `gone` answers 404 (discarded and removed). */
  firstImageOutcome?: string;
  /** Whether each read of the new service's deployments already lists the deploy Soldeck queued; the last one repeats. */
  firstDeployment?: boolean[];
} = {}) {
  const calls: Call[] = [];
  let changeIndex = 0;
  let stageIndex = 0;
  let rolloutIndex = 0;
  let listIndex = 0;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    // The account's access check is answered (every permission granted) but not recorded.
    if (url === '/api/cloud-targets/t-1/access') return Response.json(accessAnswer({ cloudTargetId: 't-1' }));
    calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url === '/api/environments/env-1/services' && method === 'POST') {
      return createStatus === 202
        ? Response.json({ resource: { id: 'svc-1', name: 'web' }, change: { id: 'chg-1', status: 'planning' } }, { status: 202 })
        : Response.json({ error: 'A Service named web already exists.' }, { status: createStatus });
    }
    if (url.startsWith('/api/environments/env-1/changes?changeId=chg-1')) {
      const status = changes[Math.min(changeIndex++, changes.length - 1)];
      if (status === 'gone') return Response.json({ error: 'Resource change not found.' }, { status: 404 });
      return Response.json({ id: 'chg-1', status, errorMessage: status === 'failed' ? changeError ?? 'Quota exceeded.' : null,
        firstImage: { image: IMAGE, promote: true, outcome: status === 'failed' || status === 'discarded' ? firstImageOutcome : 'waiting' } });
    }
    if (url === '/api/environments/env-1/deployments' && method === 'POST') {
      const status = stage[Math.min(stageIndex++, stage.length - 1)];
      return status === 202
        ? Response.json({ id: 'dep-1', status: 'queued' }, { status: 202 })
        : Response.json({ error: stageError }, { status });
    }
    if (url === '/api/environments/env-1/deployments?managedResourceId=svc-1' && method === 'GET') {
      const listed = firstDeployment[Math.min(listIndex++, firstDeployment.length - 1)];
      return Response.json({ deployments: listed ? [{ id: 'dep-1', status: 'queued', image: IMAGE }] : [] });
    }
    if (url === '/api/deployments/dep-1' && method === 'GET') {
      return Response.json(rollout[Math.min(rolloutIndex++, rollout.length - 1)]);
    }
    return Response.json({ error: 'unexpected' }, { status: 500 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return calls;
}

/** Renders the image step and waits until the account's access check has answered. */
async function renderImage(protectedName?: string, target: { id: string; name: string } | null = null) {
  render(<ContainerImageDeploy environmentId="env-1" cloudTargetId="t-1" protectedName={protectedName} pollIntervalMs={1}
    target={target} />);
  await waitForAccess();
}

async function waitForAccess() {
  await waitFor(() => expect(screen.queryByText('Checking what your Google account can do…')).toBeNull());
}

/** Standard environments ask for the image once; Protected ones also need the typed environment name. */
function fillImageForm(protectedConfirmation?: string) {
  fireEvent.change(screen.getByLabelText(/^Image to deploy$/), { target: { value: IMAGE } });
  if (protectedConfirmation !== undefined) {
    fireEvent.change(screen.getByLabelText(/^Type \S+ to confirm/), { target: { value: protectedConfirmation } });
  }
}

beforeEach(() => {
  workspace = {};
});

afterEach(() => {
  cleanup();
  resetProjectAccessCache();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('Deploy flow: source step', () => {
  const environments = [
    { id: 'env-1', name: 'staging', protectionTier: 'standard' as const },
    { id: 'env-2', name: 'prod', protectionTier: 'protected' as const },
  ];

  it('offers the two code sources, shows the matching step 2, and links blueprints from a quiet footer', () => {
    render(<DeployFlow cloudTargetId="t-1" environmentId="env-1" environments={environments} canInstall githubSetup="connected" />);
    const sources = within(screen.getByRole('group', { name: '1. Source' })).getAllByRole('radio');
    expect(sources.map(radio => (radio as HTMLInputElement).value)).toEqual(['github', 'image']);
    expect(screen.getByTestId('github-form').textContent).toBe('env-1:connected:standard');
    expect(within(screen.getByTestId('blueprint-footer')).getByRole('link', { name: 'Start from a blueprint' }).getAttribute('href'))
      .toBe('/blueprints?projectId=t-1&environmentId=env-1&from=deploy');

    // The image card names every registry Soldeck deploys from (docs/images-and-registries.md).
    expect(screen.getByText('An image from Artifact Registry, or a public one from Docker Hub, ghcr.io or quay.io, by tag or digest.')).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: /Container image/ }));
    expect(screen.queryByTestId('github-form')).toBeNull();
    expect(screen.getByLabelText(/^Image to deploy$/)).toBeTruthy();
  });

  it('keeps ?source=template working: the blueprint panel opens and links the catalog', () => {
    render(<DeployFlow cloudTargetId="t-1" environmentId="env-1" environments={environments} canInstall initialSource="template" />);
    expect(screen.getByRole('link', { name: /Browse blueprints/ }).getAttribute('href')).toBe('/blueprints?projectId=t-1&environmentId=env-1&from=deploy');
    expect(screen.queryByTestId('blueprint-footer')).toBeNull();
  });

  it('defaults the environment to the current one and lists the others, marking Protected ones', () => {
    render(<DeployFlow cloudTargetId="t-1" environmentId="env-1" environments={environments} canInstall={false} />);
    const select = screen.getByRole('combobox', { name: 'Environment' }) as HTMLSelectElement;
    expect(select.value).toBe('env-1');
    expect([...select.options].map(option => option.text)).toEqual(['staging', 'prod (Protected)']);
  });

  it('keeps GitHub unavailable as a warning with the guide and a way to the image source, without hiding the other sources', () => {
    render(<DeployFlow cloudTargetId="t-1" environmentId="env-1" environments={environments} canInstall
      githubUnavailable={GITHUB_APP_NOT_SET_UP} />);
    expect(screen.getByTestId('github-app-not-set-up').textContent).toBe(GITHUB_APP_NOT_SET_UP);
    expect(screen.getByTestId('github-app-guide').textContent).toContain(GITHUB_APP_GUIDE_PATH);
    expect(screen.queryByRole('link', { name: /GitHub App guide/ })).toBeNull();
    expect(screen.queryByTestId('github-form')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Deploy a container image instead' }));
    expect(screen.getByRole<HTMLInputElement>('radio', { name: /Container image/ }).checked).toBe(true);
    expect(screen.getByLabelText(/^Image to deploy$/)).toBeTruthy();
  });

  it('passes the Protected environment name to the GitHub form unchanged', () => {
    render(<DeployFlow cloudTargetId="t-1" environmentId="env-2" environments={environments} canInstall protectedName="prod" />);
    expect(screen.getByTestId('github-form').textContent).toBe('env-2:none:prod');
  });
});

describe('Deploy flow: target service', () => {
  const environments = [{ id: 'env-1', name: 'staging', protectionTier: 'standard' as const }];
  const services: DeployTargetService[] = [
    { id: 'svc-9', name: 'web', origin: 'managed', disabledReason: null },
    { id: 'svc-8', name: 'legacy', origin: 'managed', disabledReason: ADOPTED_SERVICE_REASON },
    { id: 'ext-1', name: 'billing', origin: 'external', disabledReason: EXTERNAL_SERVICE_REASON },
  ];
  const flow = (props: Partial<Parameters<typeof DeployFlow>[0]> = {}) => render(
    <DeployFlow cloudTargetId="t-1" environmentId="env-1" environments={environments} canInstall services={services} {...props} />,
  );

  beforeEach(() => { window.history.replaceState(null, '', '/projects/t-1/environments/env-1/deploy'); });

  it('offers New service and the services of the environment, the ones Soldeck cannot deploy to disabled with the reason', () => {
    flow({ initialSource: 'image' });
    const step = within(screen.getByRole('region', { name: 'Service' })).getByRole('group', { name: 'Deploy to' });
    const radios = within(step).getAllByRole<HTMLInputElement>('radio');
    expect(radios.map(radio => radio.value)).toEqual(['new', 'svc-9', 'svc-8', 'ext-1']);
    expect(radios.map(radio => radio.disabled)).toEqual([false, false, true, true]);
    expect(radios[0].checked).toBe(true);
    const billing = within(step).getByRole('radio', { name: /billing/ });
    expect(document.getElementById(billing.getAttribute('aria-describedby')!)?.textContent).toBe(EXTERNAL_SERVICE_REASON);
    const legacy = within(step).getByRole('radio', { name: /legacy/ });
    expect(document.getElementById(legacy.getAttribute('aria-describedby')!)?.textContent).toBe(ADOPTED_SERVICE_REASON);
  });

  it('numbers the steps Source, Image, Service, Review', () => {
    flow({ initialSource: 'image' });
    expect(screen.getAllByRole('heading', { level: 2 }).map(heading => heading.textContent)).toEqual(['2. Image', '3. Service', '4. Review']);
    expect(screen.getByText('1. Source')).toBeTruthy();
    expect(screen.queryByText(/Name and environment/)).toBeNull();
  });

  it('preselects the service from the link and summarises the update', () => {
    flow({ initialSource: 'image', initialTarget: 'svc-9' });
    expect(screen.getByRole<HTMLInputElement>('radio', { name: /^web/ }).checked).toBe(true);
    expect(screen.queryByLabelText(/Service name/)).toBeNull();
    expect(screen.getByTestId('deploy-summary').textContent).toBe('Updates web: new revision, sends 100% of traffic to it.');
  });

  it('starts with "without traffic" for ?traffic=none', () => {
    flow({ initialSource: 'image', initialTarget: 'svc-9', initialPromote: false });
    expect(screen.getByRole<HTMLInputElement>('checkbox', { name: /Deploy without traffic/ }).checked).toBe(true);
    expect(screen.getByTestId('deploy-summary').textContent).toContain('new revision with no traffic');
  });

  it('writes source, service and traffic to the URL as they change', () => {
    flow();
    const url = () => `${window.location.pathname}${window.location.search}`;
    fireEvent.click(screen.getByRole('radio', { name: /Container image/ }));
    expect(url()).toBe('/projects/t-1/environments/env-1/deploy?source=image');
    fireEvent.click(screen.getByRole('radio', { name: /^web/ }));
    expect(url()).toBe('/projects/t-1/environments/env-1/deploy?source=image&service=svc-9');
    fireEvent.click(screen.getByRole('checkbox', { name: /Deploy without traffic/ }));
    expect(url()).toBe('/projects/t-1/environments/env-1/deploy?source=image&service=svc-9&traffic=none');
    fireEvent.click(screen.getByRole('radio', { name: /New service/ }));
    expect(url()).toBe('/projects/t-1/environments/env-1/deploy?source=image&traffic=none');
    fireEvent.click(screen.getByRole('checkbox', { name: /Deploy without traffic/ }));
    expect(url()).toBe('/projects/t-1/environments/env-1/deploy?source=image');
  });

  it('keeps the image when the target changes', () => {
    flow({ initialSource: 'image' });
    fireEvent.change(screen.getByLabelText(/^Image to deploy$/), { target: { value: IMAGE } });
    fireEvent.click(screen.getByRole('radio', { name: /^web/ }));
    expect(screen.getByLabelText<HTMLInputElement>(/^Image to deploy$/).value).toBe(IMAGE);
    expect(screen.getByTestId('deploy-summary').textContent).toBe('Updates web: new revision, sends 100% of traffic to it.');
  });

  it('ignores a disabled or unknown service as the initial target', () => {
    flow({ initialSource: 'image', initialTarget: 'ext-1' });
    expect(screen.getByRole<HTMLInputElement>('radio', { name: /New service/ }).checked).toBe(true);
    expect(screen.getByLabelText(/Service name/)).toBeTruthy();
  });

  it('shows why the service in the link was not preselected', () => {
    flow({ initialSource: 'image', targetNotice: 'The service in the link is not in this environment. Choose where to deploy below.' });
    expect(screen.getByText(/The service in the link is not in this environment/)).toBeTruthy();
  });

  it('for GitHub and an existing service, leads to that service\'s Git source settings instead of creating a service', () => {
    flow({ initialSource: 'github', initialTarget: 'svc-9' });
    expect(screen.queryByTestId('github-form')).toBeNull();
    expect(screen.getByRole('link', { name: /Open Git source settings of web/ }).getAttribute('href')).toBe('/services/managed/svc-9?tab=settings');
    // The picker is still there to go back to a new service.
    fireEvent.click(screen.getByRole('radio', { name: /New service/ }));
    expect(screen.getByTestId('github-form')).toBeTruthy();
  });

  it('says a template creates new resources only and does not change the chosen service', () => {
    flow({ initialSource: 'template', initialTarget: 'svc-9' });
    // Some blueprints run a ready-made app (n8n, Umami), so the page must not say "infrastructure only".
    expect(screen.getByText(/Some deploy a ready-made app; others set up infrastructure for your own code\. web is not changed/)).toBeTruthy();
    expect(screen.queryByText(/infrastructure only/)).toBeNull();
    expect(screen.getByRole('link', { name: /Browse blueprints/ })).toBeTruthy();
  });

  it('warns before deploying when the project has no billing account or billing is turned off', () => {
    flow({ initialSource: 'image', billingOff: 'unlinked' });
    const warning = screen.getByTestId('deploy-billing-off');
    expect(screen.getByText('This project has no billing account')).toBeTruthy();
    expect(warning.textContent).toContain('Most deploys and new resources fail until you link a billing account.');
    expect(within(warning).getByRole('link', { name: 'Open Cost & Billing' }).getAttribute('href'))
      .toBe('/projects/t-1?tab=billing&env=env-1');
    cleanup();
    flow({ initialSource: 'image', billingOff: 'disabled' });
    expect(screen.getByText('Billing is turned off for this project')).toBeTruthy();
    cleanup();
    flow({ initialSource: 'image' });
    expect(screen.queryByTestId('deploy-billing-off')).toBeNull();
  });
});

describe('Deploy targets', () => {
  const managed = (overrides: Record<string, unknown>) => ({
    id: 'm', organizationId: 'o', environmentId: 'env-1', resourceType: 'service', name: 'x', computeDriver: 'cloud_run',
    spec: {}, appliedTopology: {}, status: 'healthy', consoleUrl: null, createdAt: '', updatedAt: '', ...overrides,
  }) as unknown as ManagedResource;
  const external = (overrides: Record<string, unknown>) => ({
    id: 'e', resourceType: 'service', nativeName: 'x', region: 'us-central1', status: 'ready', metadata: {}, ...overrides,
  }) as unknown as ExternalResource;

  it('lists managed services first, explains every service it cannot deploy to, and leaves out managed twins and other kinds', () => {
    expect(deployTargetServices([
      managed({ id: 'm-web', name: 'web' }),
      managed({ id: 'm-api', name: 'api' }),
      managed({ id: 'm-new', name: 'fresh', appliedTopology: null, status: 'pending' }),
      managed({ id: 'm-bad', name: 'broken', appliedTopology: null, status: 'failed' }),
      managed({ id: 'm-adopted', name: 'adopted', adoption: { identity: { nativeName: 'old-name' } } }),
      managed({ id: 'm-db', name: 'db', resourceType: 'database' }),
    ], [
      external({ id: 'e-web', nativeName: 'web' }),
      external({ id: 'e-old', nativeName: 'old-name' }),
      external({ id: 'e-other', nativeName: 'billing' }),
      external({ id: 'e-region', nativeName: 'faraway', region: 'europe-west1' }),
      external({ id: 'e-job', nativeName: 'nightly', resourceType: 'job' }),
    ], 'us-central1')).toEqual([
      { id: 'm-adopted', name: 'adopted', origin: 'managed', disabledReason: ADOPTED_SERVICE_REASON },
      { id: 'm-api', name: 'api', origin: 'managed', disabledReason: null },
      { id: 'm-bad', name: 'broken', origin: 'managed', disabledReason: 'Setting up this service failed. Fix or remove it from its page first.' },
      { id: 'm-new', name: 'fresh', origin: 'managed', disabledReason: 'Available once this service is set up in Google Cloud.' },
      { id: 'm-web', name: 'web', origin: 'managed', disabledReason: null },
      { id: 'e-other', name: 'billing', origin: 'external', disabledReason: EXTERNAL_SERVICE_REASON },
    ]);
  });
});

describe('Deploy flow: container image', () => {
  it('keeps Advanced collapsed and submits exactly the New Service defaults', async () => {
    const calls = stubApi();
    await renderImage();
    expect((screen.getByTestId('advanced-sizing') as HTMLDetailsElement).open).toBe(false);
    // Port is shown under the image, not hidden in Advanced: an image on another port fails to start.
    const port = screen.getByLabelText(/^Port/) as HTMLInputElement;
    expect(port.value).toBe('8080');
    expect(screen.getByTestId('advanced-sizing').contains(port)).toBe(false);
    expect(within(screen.getByRole('region', { name: 'Image' })).getByLabelText(/^Port/)).toBe(port);
    fillImageForm();
    expect((screen.getByLabelText(/Service name/) as HTMLInputElement).value).toBe('web');
    fireEvent.click(screen.getByRole('button', { name: /^Deploy$/ }));
    await screen.findByText('Deployed');
    expect(calls[0]).toEqual({
      url: '/api/environments/env-1/services', method: 'POST',
      body: {
        name: 'web', port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 3,
        ingress: 'public', computeDriver: 'cloud_run', firstImage: { image: IMAGE, confirmationText: IMAGE, promote: true },
      },
    });
  });

  it('uses the same defaults as New resource → Service', () => {
    expect(DEFAULT_SERVICE_SIZING).toEqual({
      port: String(NEW_SERVICE_DEFAULTS.port), ingress: NEW_SERVICE_DEFAULTS.ingress, cpuPreset: NEW_SERVICE_DEFAULTS.cpuPreset,
      memoryPreset: NEW_SERVICE_DEFAULTS.memoryPreset, maxConcurrency: '', requestTimeoutSeconds: '',
      minInstances: String(NEW_SERVICE_DEFAULTS.minInstances), maxInstances: String(NEW_SERVICE_DEFAULTS.maxInstances),
    });
    expect(NEW_SERVICE_DEFAULTS).toEqual({ port: 8080, ingress: 'public', cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 3 });
    // Both read as the Deploy flow's default exposure, Authenticated.
    expect(exposureFromSpec(NEW_SERVICE_DEFAULTS)).toBe(DEFAULT_EXPOSURE);
  });

  it('sends the image with the create request and only follows the deploy Soldeck starts after setup', async () => {
    const calls = stubApi({ changes: ['planning', 'applying', 'succeeded'] });
    await renderImage();
    fillImageForm();
    fireEvent.change(screen.getByLabelText(/Service name/), { target: { value: 'api' } });
    fireEvent.change(screen.getByLabelText(/^Port/), { target: { value: '3000' } });
    fireEvent.click(screen.getByText('Advanced'));
    fireEvent.change(screen.getByLabelText(/Maximum concurrency/), { target: { value: '40' } });
    expect(screen.getByTestId('deploy-summary').textContent)
      .toBe("Creates a new authenticated service api: reachable from the internet, but only by callers with Google Cloud permission to call it. Scales 0–3 instances and sends 100% of traffic to the new revision.");
    fireEvent.click(screen.getByRole('button', { name: /^Deploy$/ }));
    await screen.findByText('Deployed');
    expect(screen.getByText(/api now sends 100% of traffic to the new revision web-00002/)).toBeTruthy();

    expect(calls.map(call => `${call.method} ${call.url}`)).toEqual([
      'POST /api/environments/env-1/services',
      'GET /api/environments/env-1/changes?changeId=chg-1',
      'GET /api/environments/env-1/changes?changeId=chg-1',
      'GET /api/environments/env-1/changes?changeId=chg-1',
      'GET /api/environments/env-1/deployments?managedResourceId=svc-1',
      'GET /api/deployments/dep-1',
      'GET /api/deployments/dep-1',
    ]);
    // Standard environment: the image is typed once and sent as its own confirmation, which the server still checks.
    // The page never asks for the deploy itself: Soldeck queues it when the setup is applied.
    expect(calls[0].body).toMatchObject({ name: 'api', port: 3000, maxConcurrency: 40,
      firstImage: { image: IMAGE, confirmationText: IMAGE, promote: true } });
    expect(screen.getByRole('link', { name: /Open api/ }).getAttribute('href')).toBe('/services/managed/svc-1');
  });

  it('deploys a Docker Hub tag: shows what will run, sends the tag as typed, and follows the deploy pinned to its digest', async () => {
    const digest = `sha256:${'ab12cd34ef56'.padEnd(64, '0')}`;
    const pinned = `docker.io/library/nginx@${digest}`;
    const calls = stubApi({ changes: ['applying', 'succeeded'] });
    const api = globalThis.fetch;
    // The image read API (modelled on what the server answers for Docker Hub), then the deploy calls as before.
    // The deploy Soldeck queued records the pinned digest and the canonical tag reference.
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('/api/images/tags?')) {
        return Response.json({ registry: 'docker-hub', repository: 'docker.io/library/nginx', tags: [
          { tag: '1.27', digest, updatedAt: '2026-12-02T23:34:08Z' },
        ] });
      }
      if (url.startsWith('/api/images/resolve?')) {
        return Response.json({ canonical: pinned, registry: 'docker-hub', repository: 'docker.io/library/nginx', tag: '1.27',
          digest, platforms: ['linux/amd64', 'linux/arm64'] });
      }
      if (url === '/api/environments/env-1/deployments?managedResourceId=svc-1') {
        calls.push({ url, method: 'GET' });
        return Response.json({ deployments: [{ id: 'dep-1', status: 'queued', image: pinned, imageReference: 'docker.io/library/nginx:1.27' }] });
      }
      return api(input, init);
    }));
    render(<ContainerImageDeploy environmentId="env-1" cloudTargetId="t-1" pollIntervalMs={1} imageDebounceMs={0} />);
    await waitForAccess();
    fireEvent.change(screen.getByLabelText(/^Image to deploy$/), { target: { value: 'nginx:1.27' } });
    expect(await screen.findByText('nginx:1.27 → digest sha256:ab12cd34ef56… (linux/amd64)')).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>(/Service name/).value).toBe('nginx');
    // The picker hands the looked-up image to the form in an effect after it shows it: let that render
    // land before clicking, as a person always does (a slow machine showed the click winning the race).
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: /^Deploy$/ }));
    await screen.findByText('Deployed');
    expect(calls[0].body).toMatchObject({ name: 'nginx', firstImage: { image: 'nginx:1.27', confirmationText: 'nginx:1.27', promote: true,
      expectedDigest: digest } });
  });

  it('a tag that moved since the field showed it: the server refuses, the form says so and shows the new digest', async () => {
    const shown = `sha256:${'ab12cd34ef56'.padEnd(64, '0')}`;
    const moved = `sha256:${'99887766aabb'.padEnd(64, '0')}`;
    let resolves = 0;
    const sent: unknown[] = [];
    stubApi();
    const api = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('/api/images/tags?')) return Response.json({ registry: 'docker-hub', repository: 'docker.io/library/nginx', tags: [] });
      if (url.startsWith('/api/images/resolve?')) {
        resolves += 1;
        const digest = resolves === 1 ? shown : moved;
        return Response.json({ canonical: `docker.io/library/nginx@${digest}`, registry: 'docker-hub', repository: 'docker.io/library/nginx',
          tag: '1.27', digest, platforms: ['linux/amd64'] });
      }
      if (url === '/api/environments/env-1/services' && init?.method === 'POST') {
        sent.push(JSON.parse(String(init.body)));
        // What the server answers when the tag resolves to another digest than the page sent (HTTP 409).
        return Response.json({ error: `The tag now points to another image: ${moved}. Check it and deploy again.` }, { status: 409 });
      }
      return api(input, init);
    }));
    render(<ContainerImageDeploy environmentId="env-1" cloudTargetId="t-1" pollIntervalMs={1} imageDebounceMs={0} />);
    await waitForAccess();
    fireEvent.change(screen.getByLabelText(/^Image to deploy$/), { target: { value: 'nginx:1.27' } });
    expect(await screen.findByText('nginx:1.27 → digest sha256:ab12cd34ef56… (linux/amd64)')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Deploy$/ }));
    expect(await screen.findByText(/The tag now points to another image/)).toBeTruthy();
    expect(sent[0]).toMatchObject({ firstImage: { image: 'nginx:1.27', expectedDigest: shown } });
    // The field looked the tag up again, without its kept answer: it shows what would run now.
    expect(await screen.findByText('nginx:1.27 → digest sha256:99887766aabb… (linux/amd64)')).toBeTruthy();
    expect(resolves).toBe(2);
  });

  it('asks for the image only once in a standard environment', async () => {
    stubApi();
    await renderImage();
    expect(screen.queryByLabelText(/to confirm/)).toBeNull();
    const submit = screen.getByRole<HTMLButtonElement>('button', { name: /^Deploy$/ });
    expect(submit.disabled).toBe(true);
    fillImageForm();
    expect(submit.disabled).toBe(false);
  });

  it('deploys without traffic when asked, and says how to promote later', async () => {
    const calls = stubApi({ rollout: [{ id: 'dep-1', status: 'succeeded', revisionName: 'web-00002', rolloutOutcome: 'staged' }] });
    await renderImage();
    fillImageForm();
    fireEvent.click(screen.getByRole('checkbox', { name: /Deploy without traffic \(promote later from the service page\)/ }));
    expect(screen.getByTestId('deploy-summary').textContent)
      .toBe("Creates a new authenticated service web: reachable from the internet, but only by callers with Google Cloud permission to call it. Scales 0–3 instances. The new revision gets no traffic until you promote it from the service page.");
    fireEvent.click(screen.getByRole('button', { name: /^Deploy$/ }));
    await screen.findByText('New revision ready');
    expect(calls[0].body).toMatchObject({ firstImage: { promote: false } });
    expect(screen.getByRole('link', { name: /Open web revisions/ }).getAttribute('href')).toBe('/services/managed/svc-1?tab=revisions');
  });

  it('reports honestly when promotion did not run, with the reason', async () => {
    stubApi({ rollout: [{ id: 'dep-1', status: 'succeeded', revisionName: 'web-00002', rolloutOutcome: 'staged', rolloutReason: 'promotion_paused' }] });
    await renderImage();
    fillImageForm();
    fireEvent.click(screen.getByRole('button', { name: /^Deploy$/ }));
    await screen.findByText('New revision ready, traffic not moved');
    expect(screen.getByText(/Automatic promotion is paused\./)).toBeTruthy();
  });

  it('shows a failed deployment and that the current revision keeps serving', async () => {
    stubApi({ rollout: [{ id: 'dep-1', status: 'failed', errorMessage: 'Container failed to start on port 8080.' }] });
    await renderImage();
    fillImageForm();
    fireEvent.click(screen.getByRole('button', { name: /^Deploy$/ }));
    await screen.findByText('The deployment failed');
    expect(screen.getByText(/Container failed to start on port 8080\. The current revision keeps serving\./)).toBeTruthy();
  });

  it('rejects an image from a registry Soldeck does not support before creating anything', async () => {
    const calls = stubApi();
    await renderImage();
    fireEvent.change(screen.getByLabelText(/^Image to deploy$/), { target: { value: 'registry.gitlab.com/acme/web:1.0' } });
    fireEvent.change(screen.getByLabelText(/Service name/), { target: { value: 'web' } });
    fireEvent.click(screen.getByRole('button', { name: /^Deploy$/ }));
    expect(screen.getAllByText(/Images from registry\.gitlab\.com are not supported yet\. Use an Artifact Registry image/).length).toBeGreaterThan(0);
    expect(calls).toHaveLength(0);
  });

  it('on a Protected environment requires the environment name, sends it, and waits for plan approval', async () => {
    const calls = stubApi({ changes: ['awaiting_confirmation', 'awaiting_confirmation', 'applying', 'succeeded'], rollout: [
      { id: 'dep-1', status: 'rolling_out' }, { ...PROMOTED, rolloutOutcome: 'staged' },
    ] });
    await renderImage('prod');
    fillImageForm(IMAGE);
    // Protected environments deploy without traffic: locked on, with where to promote.
    const noTraffic = screen.getByRole<HTMLInputElement>('checkbox', { name: /Deploy without traffic/ });
    expect(noTraffic.checked).toBe(true);
    expect(noTraffic.disabled).toBe(true);
    expect(document.getElementById(noTraffic.getAttribute('aria-describedby') ?? '')?.textContent)
      .toBe("Protected environments deploy without traffic. After the deploy, move traffic to the new revision from the service's Deployments tab.");
    expect((screen.getByRole('button', { name: /^Deploy$/ }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.submit(screen.getByRole('button', { name: /^Deploy$/ }).closest('form')!);
    expect(calls).toHaveLength(0);
    fireEvent.change(screen.getByLabelText(/^Type prod to confirm/), { target: { value: 'prod' } });
    fireEvent.click(screen.getByRole('button', { name: /^Deploy$/ }));
    expect(await screen.findByText(/waiting for your approval/)).toBeTruthy();
    expect(screen.getByRole('link', { name: /Review it in the workspace/ }).getAttribute('href'))
      .toBe('/projects/t-1/environments/env-1?tab=resources&kind=service');
    await screen.findByText('New revision ready');
    expect(calls[0].body).toMatchObject({ firstImage: { image: IMAGE, confirmationText: 'prod', promote: false } });
    expect(calls.some(call => call.method === 'POST' && call.url.endsWith('/deployments'))).toBe(false);
  });

  it('never sends promote: true in a Protected environment, even when the flow asks for traffic', async () => {
    const calls = stubApi({ rollout: [{ ...PROMOTED, rolloutOutcome: 'staged' }] });
    render(<ContainerImageDeploy environmentId="env-1" cloudTargetId="t-1" protectedName="prod" pollIntervalMs={1}
      target={{ id: 'svc-1', name: 'web' }} promote onPromoteChange={() => {}} />);
    await waitForAccess();
    fillImageForm('prod');
    expect(screen.getByTestId('deploy-summary').textContent).toMatch(/no traffic/);
    fireEvent.click(screen.getByRole('button', { name: /^Deploy$/ }));
    await screen.findByText('New revision ready');
    expect(calls.find(call => call.url.endsWith('/deployments'))!.body).toMatchObject({ promote: false, confirmationText: 'prod' });
  });

  it('keeps promote by default and the traffic choice open in a standard environment', async () => {
    await renderImage(undefined, { id: 'svc-1', name: 'web' });
    const noTraffic = screen.getByRole<HTMLInputElement>('checkbox', { name: /Deploy without traffic/ });
    expect(noTraffic.checked).toBe(false);
    expect(noTraffic.disabled).toBe(false);
    expect(screen.queryByText(/Protected environments deploy without traffic/)).toBeNull();
  });

  it('shows a create failure on the form; nothing else is called', async () => {
    const calls = stubApi({ createStatus: 400 });
    await renderImage();
    fillImageForm();
    fireEvent.click(screen.getByRole('button', { name: /^Deploy$/ }));
    expect(await screen.findByText('A Service named web already exists.')).toBeTruthy();
    expect(calls).toHaveLength(1);
    expect(screen.getByLabelText(/^Image to deploy$/)).toBeTruthy();
  });

  it('says so when the deploy is not listed yet, and finds it on Check again; nothing is created twice', async () => {
    const calls = stubApi({ firstDeployment: [false, true] });
    await renderImage();
    fillImageForm();
    fireEvent.click(screen.getByRole('button', { name: /^Deploy$/ }));
    expect(await screen.findByText('Could not find the deploy')).toBeTruthy();
    expect(screen.getByText(/The service web is set up\. Soldeck has not started the deploy yet\./)).toBeTruthy();
    expect(screen.getByRole('link', { name: /Open web/ }).getAttribute('href')).toBe('/services/managed/svc-1');
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await screen.findByText('Deployed');
    expect(calls.filter(call => call.url.endsWith('/services'))).toHaveLength(1);
    expect(calls.some(call => call.method === 'POST' && call.url.endsWith('/deployments'))).toBe(false);
  });

  it('says from the start that the page can be closed, and sends nothing more once it is', async () => {
    const calls = stubApi({ changes: ['planning'] });
    await renderImage();
    fillImageForm();
    fireEvent.click(screen.getByRole('button', { name: /^Deploy$/ }));
    expect((await screen.findByTestId('leave-page-note')).textContent)
      .toBe('You can leave this page. Soldeck deploys the image as soon as the service is set up, and the service page shows how it went.');
    await waitFor(() => expect(calls.length).toBeGreaterThan(1));
    cleanup();
    const sent = calls.length;
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(calls).toHaveLength(sent);
    expect(calls.filter(call => call.method === 'POST')).toEqual([expect.objectContaining({ url: '/api/environments/env-1/services' })]);
  });

  it('stops with a link to the service when setup fails, and never deploys', async () => {
    const calls = stubApi({ changes: ['failed'] });
    await renderImage();
    fillImageForm();
    fireEvent.click(screen.getByRole('button', { name: /^Deploy$/ }));
    expect(await screen.findByText('Setup failed')).toBeTruthy();
    expect(screen.getByText(/Quota exceeded\./)).toBeTruthy();
    expect(screen.getByRole('link', { name: /Open web/ }).getAttribute('href')).toBe('/services/managed/svc-1');
    expect(screen.getByText(/When you try the setup again, Soldeck still deploys this image once it succeeds\./)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Check again' })).toBeNull();
    expect(calls.some(call => call.url.includes('/deployments'))).toBe(false);
  });

  it('says a discarded setup created nothing and will not deploy the image, without calling it a failure', async () => {
    const calls = stubApi({ changes: ['awaiting_confirmation', 'discarded'], firstImageOutcome: 'discarded' });
    await renderImage();
    fillImageForm();
    fireEvent.click(screen.getByRole('button', { name: /^Deploy$/ }));
    expect(await screen.findByText('Change discarded')).toBeTruthy();
    expect(screen.getByText(/nothing was created in Google Cloud and the image will not be deployed/)).toBeTruthy();
    expect(screen.queryByText('Setup failed')).toBeNull();
    expect(screen.queryByText(/still deploys this image/)).toBeNull();
    expect(calls.some(call => call.url.includes('/deployments'))).toBe(false);
  });

  it('says the same when the discarded change took the new service with it (the change is gone)', async () => {
    stubApi({ changes: ['awaiting_confirmation', 'gone'] });
    await renderImage();
    fillImageForm();
    fireEvent.click(screen.getByRole('button', { name: /^Deploy$/ }));
    expect(await screen.findByText('Change discarded')).toBeTruthy();
    expect(screen.getByText(/web was removed from Soldeck with it\./)).toBeTruthy();
    expect(screen.queryByText('Could not check the setup')).toBeNull();
    expect(screen.queryByRole('link', { name: /Open web/ })).toBeNull();
  });

  it('says the image was not deployed when the setup reached Google Cloud but did not finish', async () => {
    stubApi({ changes: ['failed'], changeError: 'A follow-up step did not finish.', firstImageOutcome: 'incomplete' });
    await renderImage();
    fillImageForm();
    fireEvent.click(screen.getByRole('button', { name: /^Deploy$/ }));
    expect(await screen.findByText('Setup did not finish')).toBeTruthy();
    expect(screen.getByText(/Soldeck did not deploy the image/)).toBeTruthy();
    expect(screen.getByText(/deploy the image to web from Deploy/)).toBeTruthy();
    expect(screen.queryByText(/still deploys this image/)).toBeNull();
    expect(screen.getByRole('link', { name: /Open web/ }).getAttribute('href')).toBe('/services/managed/svc-1');
  });

  it('asks for attention, not a retry, when Soldeck cannot tell whether the setup finished', async () => {
    stubApi({ changes: ['recovery_required'] });
    await renderImage();
    fillImageForm();
    fireEvent.click(screen.getByRole('button', { name: /^Deploy$/ }));
    expect(await screen.findByText('Setup needs your attention')).toBeTruthy();
    expect(screen.queryByText('Setup failed')).toBeNull();
  });
});

describe('Deploy flow: container image to an existing service', () => {
  const web = { id: 'svc-9', name: 'web' };

  it('only deploys to the chosen service: no service is created, the new revision is promoted', async () => {
    const calls = stubApi();
    await renderImage(undefined, web);
    expect(screen.queryByLabelText(/Service name/)).toBeNull();
    expect(screen.queryByTestId('advanced-sizing')).toBeNull();
    expect(screen.getByTestId('deploy-summary').textContent).toBe('Updates web: new revision, sends 100% of traffic to it.');
    fillImageForm();
    fireEvent.click(screen.getByRole('button', { name: /^Deploy$/ }));
    await screen.findByText('Deployed');
    expect(calls.map(call => `${call.method} ${call.url}`)).toEqual([
      'POST /api/environments/env-1/deployments', 'GET /api/deployments/dep-1', 'GET /api/deployments/dep-1',
    ]);
    expect(calls[0].body).toEqual({ managedResourceId: 'svc-9', action: 'stage_image', image: IMAGE, confirmationText: IMAGE, promote: true });
    expect(screen.getByRole('link', { name: /Open web/ }).getAttribute('href')).toBe('/services/managed/svc-9');
  });

  it('summarises "without traffic" and sends promote: false', async () => {
    const calls = stubApi({ rollout: [{ id: 'dep-1', status: 'succeeded', revisionName: 'web-00003', rolloutOutcome: 'staged' }] });
    await renderImage(undefined, web);
    fillImageForm();
    fireEvent.click(screen.getByRole('checkbox', { name: /Deploy without traffic/ }));
    expect(screen.getByTestId('deploy-summary').textContent)
      .toBe('Updates web: new revision with no traffic. Promote it later from the service page.');
    fireEvent.click(screen.getByRole('button', { name: /^Deploy$/ }));
    await screen.findByText('New revision ready');
    expect(calls[0].body).toMatchObject({ managedResourceId: 'svc-9', promote: false });
  });

  it('returns to the form with the server reason when the deploy is refused; nothing else is called', async () => {
    const calls = stubApi({ stage: [403], stageError: "Your Google account doesn't have run.services.update in Project." });
    await renderImage('prod', web);
    fillImageForm('prod');
    fireEvent.click(screen.getByRole('button', { name: /^Deploy$/ }));
    expect(await screen.findByText("Your Google account doesn't have run.services.update in Project.")).toBeTruthy();
    expect(calls).toHaveLength(1);
    expect(calls[0].body).toMatchObject({ confirmationText: 'prod' });
    expect(screen.getByLabelText(/^Image to deploy$/)).toBeTruthy();
  });
});

describe('container image model', () => {
  it('accepts and rejects the same digests as the server', () => {
    const cases = [
      IMAGE,
      `europe-west1-docker.pkg.dev/p/r/a/b@sha256:${'0'.repeat(64)}`,
      'us-central1-docker.pkg.dev/proj/app/web:latest',
      `us-central1-docker.pkg.dev/proj/app/../web@sha256:${'a'.repeat(64)}`,
      `docker.io/library/nginx@sha256:${'a'.repeat(64)}`,
      `us-central1-docker.pkg.dev/proj/app/web@sha256:${'A'.repeat(64)}`,
      '',
    ];
    for (const value of cases) {
      const server = (() => { try { parseApprovedImageDigest(value); return true; } catch { return false; } })();
      expect(isApprovedImageDigest(value), value).toBe(server);
    }
  });

  it('suggests a service name from the image path', () => {
    expect(serviceNameFromImage(IMAGE)).toBe('web');
    expect(serviceNameFromImage(`us-docker.pkg.dev/p/r/9lives@sha256:${'a'.repeat(64)}`)).toBe('service-9lives');
  });
});

/** Answers the account's access for `t-1`; `granted` defaults to every checked permission. */
function stubAccess(answer = accessAnswer({ cloudTargetId: 't-1' })) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => (String(input).includes('/access')
    ? Response.json(answer)
    : Response.json({ error: 'unexpected' }, { status: 500 }))));
}

function withAccess(children: React.ReactNode) {
  return <ProjectAccessProvider cloudTargetId="t-1" project="Project">{children}</ProjectAccessProvider>;
}

describe('Deploy button', () => {
  it.each([
    // While access is being checked, Deploy is shown disabled with a neutral sentence, not hidden.
    ['loading', null, false, false, 'Checking what your Google account can do…'],
    ['granted', accessAnswer({ cloudTargetId: 't-1' }), false, true, null],
    ['missing run.services.update', accessAnswer({ cloudTargetId: 't-1', granted: allBut('run.services.update') }), false, false,
      deniedReason('run.services.update')],
    ['unknown (Google did not answer)', accessAnswer({ cloudTargetId: 't-1', granted: [], error: 'Google did not answer.' }), false, true, null],
    ['granted but disconnected', accessAnswer({ cloudTargetId: 't-1' }), true, false, 'Reconnect this GCP project from Projects to deploy a Service.'],
  ] as const)('access %s, disconnected %s → link %s', async (_label, answer, disconnected, shown, reason) => {
    if (answer) stubAccess(answer);
    else vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => {})));
    workspace = { target: { id: 't-1' }, environment: { id: 'env-1' } };
    render(withAccess(<DeployButton disconnected={disconnected} />));
    if (answer) await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
    if (shown) await screen.findByRole('link', { name: 'Deploy' });
    else if (answer) await waitFor(() => expect(screen.getByRole('button', { name: 'Deploy' }).parentElement?.getAttribute('title')).toBe(reason));
    const link = screen.queryByRole('link', { name: 'Deploy' });
    expect(Boolean(link)).toBe(shown);
    if (link) expect(link.getAttribute('href')).toBe('/projects/t-1/environments/env-1/deploy');
    const disabled = screen.queryByRole<HTMLButtonElement>('button', { name: 'Deploy' });
    if (reason) {
      // Explained, not hidden: a disabled button (never a followable link) with the reason
      // on hover and announced to screen readers.
      expect(disabled?.disabled).toBe(true);
      expect(disabled?.closest('a')).toBeNull();
      expect(disabled?.parentElement?.getAttribute('title')).toBe(reason);
      const describedBy = disabled?.getAttribute('aria-describedby');
      expect(describedBy && document.getElementById(describedBy)?.textContent).toBe(reason);
    } else {
      expect(disabled).toBeNull();
    }
  });
});

describe('Deployments tab sources', () => {
  const managed = [
    { id: 'svc-1', resourceType: 'service', name: 'web', status: 'healthy', spec: {} },
    { id: 'job-1', resourceType: 'job', name: 'migrate', status: 'healthy', spec: {} },
  ];
  function tabWorkspace(overrides: Record<string, unknown> = {}) {
    return {
      ready: true, deployments: [], deploymentSources: [], deploymentProtectionNames: {}, liveItems: [],
      environment: { id: 'env-1', name: 'staging' }, target: { id: 't-1' }, protectedEnvironment: false,
      managed, resourceName: () => undefined, refresh: vi.fn(), notify: vi.fn(),
      ...overrides,
    };
  }

  it('links a Service row to its Settings for the Git source and keeps Connect repository only for Jobs', () => {
    workspace = tabWorkspace();
    render(<DeploymentsTab />);
    const service = screen.getByRole('link', { name: 'web' }).closest('li')!;
    expect(within(service).queryByRole('button', { name: /Connect repository/ })).toBeNull();
    expect(within(service).getByRole('link', { name: /Open the Git source settings of web/ }).getAttribute('href'))
      .toBe('/services/managed/svc-1?tab=settings');
    const job = screen.getByRole('link', { name: 'migrate' }).closest('li')!;
    fireEvent.click(within(job).getByRole('button', { name: 'Connect repository to migrate' }));
    expect(screen.getByRole('heading', { name: 'Connect repository' })).toBeTruthy();
  });

  it('keeps the Job source action available on a Protected environment', () => {
    workspace = tabWorkspace({ protectedEnvironment: true });
    render(<DeploymentsTab />);
    const connect = screen.getByRole<HTMLButtonElement>('button', { name: 'Connect repository to migrate' });
    expect(connect.disabled).toBe(false);
    expect(connect.getAttribute('aria-disabled')).not.toBe('true');
    expect(connect.closest('[data-gated]')).toBeNull();
  });

  it('offers Deploy in the empty state', () => {
    workspace = tabWorkspace({ managed: [] });
    render(<DeploymentsTab />);
    expect(screen.getByRole('link', { name: 'Deploy' }).getAttribute('href')).toBe('/projects/t-1/environments/env-1/deploy');
    expect(screen.queryByText(/Deploy from GitHub/)).toBeNull();
  });

  it('labels History honestly: Superseded, Removed, and one "Removed resource" filter option', () => {
    const at = (day: number) => `2026-12-0${day}T00:00:00.000Z`;
    workspace = tabWorkspace({
      deployments: [
        { id: 'd4', managedResourceId: 'svc-1', status: 'succeeded', commitSha: 'aaaaaaa1', createdAt: at(5) },
        { id: 'd3', managedResourceId: 'svc-1', status: 'succeeded', commitSha: 'bbbbbbb2', createdAt: at(4) },
        { id: 'd2', managedResourceId: 'gone-1', status: 'succeeded', commitSha: 'ccccccc3', createdAt: at(3) },
        { id: 'd1', managedResourceId: 'gone-2', status: 'succeeded', commitSha: 'ddddddd4', createdAt: at(2) },
      ],
      resourceName: (id: string) => id === 'svc-1' ? { name: 'web', kind: 'service' } : undefined,
    });
    render(<DeploymentsTab />);
    const history = screen.getByRole('region', { name: 'History' });
    const row = (sha: string) => within(history).getByText(sha.slice(0, 7)).closest('li')!;
    // The active deployment uses the shared status vocabulary: Healthy (never "Live" or "Succeeded").
    expect(within(row('aaaaaaa1')).getByText('Healthy')).toBeTruthy();
    expect(within(row('aaaaaaa1')).queryByText(/^(Live|Succeeded)$/)).toBeNull();
    expect(within(row('bbbbbbb2')).getByText('Superseded')).toBeTruthy();
    expect(within(row('ccccccc3')).getByText('Removed')).toBeTruthy();
    expect(within(row('ddddddd4')).getByText('Removed')).toBeTruthy();
    const filter = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Filter Deployments by resource' });
    expect(Array.from(filter.options).map(option => option.textContent)).toEqual(['All resources', 'web', 'Removed resource']);
    fireEvent.change(filter, { target: { value: filter.options[2].value } });
    expect(within(history).queryByText('aaaaaaa')).toBeNull();
    expect(within(history).getByText('ccccccc')).toBeTruthy();
    expect(within(history).getByText('ddddddd')).toBeTruthy();
  });

  it('keeps the recorded name of a removed resource: "api (removed)"', () => {
    const at = (day: number) => `2026-12-0${day}T00:00:00.000Z`;
    workspace = tabWorkspace({
      deployments: [
        { id: 'd2', managedResourceId: 'gone-1', resourceName: 'api', status: 'succeeded', commitSha: 'fe0822b1', createdAt: at(3) },
        { id: 'd1', managedResourceId: 'gone-2', resourceName: null, status: 'succeeded', commitSha: 'ddddddd4', createdAt: at(2) },
      ],
      resourceName: () => undefined,
    });
    render(<DeploymentsTab />);
    const history = screen.getByRole('region', { name: 'History' });
    const row = (sha: string) => within(history).getByText(sha.slice(0, 7)).closest('li')!;
    expect(within(row('fe0822b1')).getByText('api (removed)')).toBeTruthy();
    expect(within(row('ddddddd4')).getByText('Removed resource')).toBeTruthy();
    const filter = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Filter Deployments by resource' });
    expect(Array.from(filter.options).map(option => option.textContent?.trim())).toEqual(['All resources', 'api (removed)', 'Removed resource']);
  });

  it('explains instead of offering Deploy in the empty state when the Google account cannot deploy', async () => {
    stubAccess(accessAnswer({ cloudTargetId: 't-1', granted: allBut('run.services.update') }));
    workspace = tabWorkspace({ managed: [] });
    render(withAccess(<DeploymentsTab />));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Deploy' }).parentElement?.getAttribute('title'))
      .toBe(deniedReason('run.services.update')));
    expect(screen.queryByRole('link', { name: 'Deploy' })).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Deploy' }).disabled).toBe(true);
  });
});

describe('/blueprints preselection', () => {
  const options = {
    targets: [
      { id: 't-1', projectId: 'a', displayName: 'A', defaultEnvironmentId: 'env-1', environments: [{ id: 'env-1' }, { id: 'env-2' }] },
      { id: 't-2', projectId: 'b', displayName: 'B', defaultEnvironmentId: null, environments: [{ id: 'env-9' }] },
    ],
  };

  beforeEach(() => {
    resolvePageAuthMock.mockResolvedValue({ status: 'authenticated', actor: { organizationId: 'o', actor: 'x' } });
    loadOptionsMock.mockResolvedValue(options);
  });

  it('passes targetId and environmentId through to the launch sheet', async () => {
    render(await BlueprintsPage({ searchParams: Promise.resolve({ targetId: 't-1', environmentId: 'env-2' }) }));
    expect(pageClientMock).toHaveBeenCalledWith(expect.objectContaining({ initialTargetId: 't-1', initialEnvironmentId: 'env-2' }));
  });

  it('drops an environment that is not in the selected project', async () => {
    render(await BlueprintsPage({ searchParams: Promise.resolve({ targetId: 't-1', environmentId: 'env-9' }) }));
    expect(pageClientMock).toHaveBeenCalledWith(expect.objectContaining({ initialTargetId: 't-1', initialEnvironmentId: null }));
  });
});

describe('the New Service form', () => {
  // Only an AI agent's proposal without an image opens it now; New resource → Service opens Deploy.
  it('says the service starts with a placeholder and the code goes on with Deploy', () => {
    expect(CREATE_DESCRIPTION.service).toContain('placeholder container');
    expect(CREATE_DESCRIPTION.service).toContain('with Deploy on the service page');
    expect(CREATE_DESCRIPTION.service).not.toContain('stage an image digest');
    expect(CREATE_DESCRIPTION.service).not.toContain('instead');
  });
});
