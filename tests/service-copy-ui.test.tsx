// @vitest-environment jsdom
// @vitest-environment-options {"url":"http://127.0.0.1:4123/projects/11111111-1111-4111-8111-111111111111/environments/22222222-2222-4222-8222-222222222222"}

/**
 * "Copy to another environment" in the browser (docs/adr/0034):
 * - the dialog lists the other environments, keeps one of another project disabled with its reason,
 *   shows what the copy would do, and continues to the target environment with ids only;
 * - the target environment reads the copy from the server again and opens its own forms filled in:
 *   the service form and the deploy form for a service that exists there, in order, each marked
 *   done once sent; the deploy form for a new service, then "CPU always allocated" on its own;
 * - nothing is written before the person saves or deploys.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { CloudTarget, Environment, ManagedResource } from '../packages/core/src/index';
import { ALL_CHECKED_PERMISSIONS, summarizeProjectAccess } from '../packages/core/src/gcp-permissions';
import { settingsNotCopied } from '../packages/core/src/service-copy';
import type { ServiceCopyPlan, ServiceCopyTarget } from '../packages/db/src/service-copy';
import { resetProjectAccessCache } from '../apps/web/src/components/project-access';
import { CopyServiceDialog } from '../apps/web/src/components/services/copy-service-dialog';
import { ResourceFormSheet } from '../apps/web/src/components/workspace/resource-form-sheet';
import { ServiceCopySection, readCopyIntent } from '../apps/web/src/components/workspace/service-copy';
import { WorkspaceProvider } from '../apps/web/src/components/workspace/workspace-context';
import { workspaceSnapshotResponse } from './workspace-snapshot-fixture';

const TARGET: CloudTarget = {
  id: '11111111-1111-4111-8111-111111111111',
  organizationId: '00000000-0000-4000-8000-000000000001',
  projectId: 'acme-sandbox-42',
  displayName: 'Sandbox',
  defaultRegion: 'us-central1',
  status: 'healthy',
  diagnostics: [],
};

/** The environment the copy goes to: the page these tests render. */
const PROD: Environment = {
  id: '22222222-2222-4222-8222-222222222222',
  organizationId: TARGET.organizationId,
  applicationId: '33333333-3333-4333-8333-333333333333',
  cloudTargetId: TARGET.id,
  name: 'prod',
  protectionTier: 'standard',
  reviewChanges: true,
};

const DEV_ID = '66666666-6666-4666-8666-666666666666';
const OTHER_PROJECT_ENV_ID = '77777777-7777-4777-8777-777777777777';
const API_DEV_ID = '44444444-4444-4444-8444-444444444444';
const API_PROD_ID = '55555555-5555-4555-8555-555555555555';
const CREATED_ID = '88888888-8888-4888-8888-888888888888';
const IMAGE = `us-central1-docker.pkg.dev/acme-sandbox-42/apps/api@sha256:${'a'.repeat(64)}`;
const OLD_IMAGE = `us-central1-docker.pkg.dev/acme-sandbox-42/apps/api@sha256:${'b'.repeat(64)}`;
const PAGE = `/projects/${TARGET.id}/environments/${PROD.id}`;

const PROD_SPEC = {
  name: 'api-prod', port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 3,
  ingress: 'private', computeDriver: 'cloud_run', env: [{ name: 'API_BASE', value: 'https://prod.internal.example' }],
};

const API_PROD: ManagedResource = {
  id: API_PROD_ID,
  organizationId: TARGET.organizationId,
  environmentId: PROD.id,
  resourceType: 'service',
  name: 'api-prod',
  computeDriver: 'cloud_run',
  consoleUrl: null,
  status: 'healthy',
  spec: PROD_SPEC,
  createdAt: '2026-12-18T10:00:00.000Z',
  updatedAt: '2026-12-18T10:00:00.000Z',
};

const SETTINGS: ServiceCopyTarget['settings'] = [
  { setting: 'port', label: 'Port', value: '4000' },
  { setting: 'cpuPreset', label: 'CPU', value: '2' },
  { setting: 'memoryPreset', label: 'Memory', value: '1Gi' },
];

function planWith(target: Partial<ServiceCopyTarget> | null): ServiceCopyPlan {
  return {
    source: { environmentId: DEV_ID, environmentName: 'dev', cloudTargetId: TARGET.id, serviceId: API_DEV_ID, serviceName: 'api-dev', image: IMAGE },
    candidates: [
      { environmentId: PROD.id, name: 'prod', cloudTargetId: TARGET.id, project: 'Sandbox', sameProject: true, protected: true, allowed: true, reason: null },
      {
        environmentId: OTHER_PROJECT_ENV_ID, name: 'staging', cloudTargetId: '99999999-9999-4999-8999-999999999999', project: 'Elsewhere',
        sameProject: false, protected: false, allowed: false, reason: 'Copying between Google Cloud projects is not supported yet.',
      },
    ],
    target: target && {
      environmentId: PROD.id, environmentName: 'prod', cloudTargetId: TARGET.id,
      services: [{ id: API_PROD_ID, name: 'api-prod' }], suggestedName: 'api-prod', service: null, settings: SETTINGS,
      newService: null, imageDiffers: false, differences: [], editSpec: null, notCopied: settingsNotCopied(false),
      ...target,
    },
  };
}

const NEW_SERVICE: Partial<ServiceCopyTarget> = {
  services: [], suggestedName: 'api-prod', service: null,
  newService: {
    spec: {
      name: 'api-prod', port: 4000, cpuPreset: '2', memoryPreset: '1Gi', minInstances: 1, maxInstances: 4,
      ingress: 'private', computeDriver: 'cloud_run', env: [{ name: 'LOG_LEVEL', value: 'debug' }],
    },
    variables: ['LOG_LEVEL'],
  },
};

const EXISTING_DIFFERENT: Partial<ServiceCopyTarget> = {
  service: { id: API_PROD_ID, name: 'api-prod', image: OLD_IMAGE },
  imageDiffers: true,
  differences: [
    { setting: 'cpuPreset', label: 'CPU', current: '1', next: '2' },
    { setting: 'memoryPreset', label: 'Memory', current: '512Mi', next: '1Gi' },
  ],
  editSpec: { ...PROD_SPEC, cpuPreset: '2', memoryPreset: '1Gi' },
  notCopied: settingsNotCopied(true),
};

const EXISTING_SAME: Partial<ServiceCopyTarget> = {
  service: { id: API_PROD_ID, name: 'api-prod', image: IMAGE }, notCopied: settingsNotCopied(true),
};

interface RecordedRequest { url: string; method: string; body?: Record<string, unknown> }

/** Answers what the dialog and an environment page ask for. `plan` gets the address the copy plan was asked at. */
function stubFetch(options: {
  plan: (url: URL) => ServiceCopyPlan | Response;
  managed?: () => ManagedResource[];
}) {
  const requests: RecordedRequest[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    requests.push({ url, method, body });
    if (url.includes('/copy-plan')) {
      const answer = options.plan(new URL(url, 'http://127.0.0.1:4123'));
      return answer instanceof Response ? answer : Response.json(answer);
    }
    if (url.includes('/api/cloud-targets/') && url.includes('/access')) {
      return Response.json({
        project: { cloudTargetId: TARGET.id, projectId: TARGET.projectId, name: TARGET.displayName },
        access: summarizeProjectAccess(TARGET.projectId, ALL_CHECKED_PERMISSIONS, 'you@example.com'),
      });
    }
    if (url === `/api/environments/${PROD.id}/services` && method === 'POST') {
      return Response.json({
        resource: { id: body?.id ?? CREATED_ID, name: String(body?.name ?? '') },
        change: { id: '99999999-9999-4999-8999-99999999aaaa', status: 'planning' },
      }, { status: 202 });
    }
    if (url === `/api/environments/${PROD.id}/deployments` && method === 'POST') {
      return Response.json({ id: 'deployment-1', status: 'queued' }, { status: 202 });
    }
    if (url.startsWith('/api/deployments/')) return Response.json({ id: url.split('/').at(-1), status: 'rolling_out' });
    if (url.includes(`/api/environments/${PROD.id}/changes?changeId=`)) return Response.json({ status: 'awaiting_confirmation' });
    if (url === `/api/environments/${PROD.id}/workspace`) {
      return workspaceSnapshotResponse({ managed: options.managed ? options.managed() : [API_PROD] });
    }
    if (url.startsWith('/api/external-resources')) {
      return Response.json({ resources: [], cloudTargets: [{ ...TARGET, lastDiscoveredAt: '2026-12-19T00:00:00.000Z' }] });
    }
    if (url.endsWith('/audit')) return Response.json([]);
    if (url.startsWith('/api/audit-log')) return Response.json({ entries: [] });
    return Response.json({});
  }));
  return requests;
}

const writes = (requests: RecordedRequest[]) => requests.filter(request => request.method !== 'GET');

function renderDialog(navigate = vi.fn()) {
  render(<CopyServiceDialog open onOpenChange={() => undefined} sourceEnvironmentId={DEV_ID} serviceId={API_DEV_ID} serviceName="api-dev" navigate={navigate} />);
  return navigate;
}

function renderPage(search: string, options: { disconnected?: boolean } = {}) {
  window.history.replaceState(null, '', `${PAGE}${search}`);
  return render(
    <WorkspaceProvider target={TARGET} environment={PROD} initialExternalResources={[]} initialAuditEntries={[]} standalone>
      <ServiceCopySection disconnected={options.disconnected} pollIntervalMs={60_000} imageDebounceMs={0} />
      <ResourceFormSheet />
    </WorkspaceProvider>,
  );
}

const step = (id: string) => screen.getAllByTestId('service-copy-step').find(item => item.getAttribute('data-step') === id)!;

beforeEach(() => {
  if (!HTMLElement.prototype.scrollTo) HTMLElement.prototype.scrollTo = () => {};
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetProjectAccessCache();
  window.history.replaceState(null, '', PAGE);
});

describe('CopyServiceDialog', () => {
  test('lists the other environments, with one of another project disabled and its reason', async () => {
    const requests = stubFetch({ plan: () => planWith(null) });
    renderDialog();

    const group = await screen.findByRole('radiogroup', { name: 'Environment to copy to' });
    const [prod, staging] = within(group).getAllByRole<HTMLButtonElement>('radio');
    expect(prod!.textContent).toContain('prod');
    expect(prod!.textContent).toContain('Protected');
    expect(prod!.disabled).toBe(false);
    expect(staging!.disabled).toBe(true);
    expect(staging!.textContent).toContain('in project Elsewhere');
    expect(staging!.textContent).toContain('Copying between Google Cloud projects is not supported yet.');
    // Nothing is summarised, and nothing can be continued, before an environment is chosen.
    expect(screen.queryByTestId('copy-summary')).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Continue' }).disabled).toBe(true);
    expect(requests[0]!.url).toBe(`/api/environments/${DEV_ID}/services/${API_DEV_ID}/copy-plan`);
  });

  test('a new service: shows the image, the settings, the variables and what is not copied, and continues with ids only', async () => {
    const requests = stubFetch({ plan: url => planWith(url.searchParams.get('targetEnvironmentId') ? NEW_SERVICE : null) });
    const navigate = renderDialog();

    fireEvent.click(await screen.findByRole('radio', { name: /prod/ }));
    const summary = await screen.findByTestId('copy-summary');
    expect(requests.at(-1)!.url).toBe(`/api/environments/${DEV_ID}/services/${API_DEV_ID}/copy-plan?targetEnvironmentId=${PROD.id}`);
    expect(within(summary).getByTestId('copy-image').textContent).toBe(IMAGE);
    expect(within(summary).getAllByTestId('copy-setting').map(row => row.textContent)).toEqual(['Port4000', 'CPU2', 'Memory1Gi']);
    expect(within(summary).getByTestId('copy-variables').textContent).toContain('LOG_LEVEL');
    expect(within(summary).getByTestId('copy-not-copied').textContent).toBe(settingsNotCopied(false).join(''));
    expect(screen.getByTestId('copy-new-name').textContent).toContain('api-prod');
    // No service there can take the copy, so there is nothing to choose between.
    expect(screen.queryByLabelText('Copy onto')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(navigate).toHaveBeenCalledWith(`${PAGE}?copyEnvironmentId=${DEV_ID}&copyServiceId=${API_DEV_ID}`);
    expect(writes(requests)).toEqual([]);
  });

  test('a service that exists there: shows only the differences, and a new service can be chosen instead', async () => {
    const requests = stubFetch({
      plan: url => {
        if (!url.searchParams.get('targetEnvironmentId')) return planWith(null);
        return planWith(url.searchParams.get('targetServiceId') === 'new' ? { ...NEW_SERVICE, services: [{ id: API_PROD_ID, name: 'api-prod' }], suggestedName: null } : EXISTING_DIFFERENT);
      },
    });
    const navigate = renderDialog();

    fireEvent.click(await screen.findByRole('radio', { name: /prod/ }));
    const summary = await screen.findByTestId('copy-summary');
    expect(within(summary).getAllByTestId('copy-difference').map(row => row.textContent)).toEqual(['CPU12', 'Memory512Mi1Gi']);
    expect(within(summary).queryByTestId('copy-setting')).toBeNull();
    expect(within(summary).getByTestId('copy-not-copied').textContent).toBe(settingsNotCopied(true).join(''));
    expect((screen.getByLabelText('Copy onto') as HTMLSelectElement).value).toBe(API_PROD_ID);

    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(navigate).toHaveBeenLastCalledWith(`${PAGE}?copyEnvironmentId=${DEV_ID}&copyServiceId=${API_DEV_ID}&copyToServiceId=${API_PROD_ID}`);

    fireEvent.change(screen.getByLabelText('Copy onto'), { target: { value: 'new' } });
    await waitFor(() => expect(screen.getByTestId('copy-new-name').textContent).toContain('You choose the name'));
    expect(requests.at(-1)!.url).toContain(`targetEnvironmentId=${PROD.id}&targetServiceId=new`);
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(navigate).toHaveBeenLastCalledWith(`${PAGE}?copyEnvironmentId=${DEV_ID}&copyServiceId=${API_DEV_ID}`);
  });

  test('nothing differs: says so and offers nothing to continue with', async () => {
    stubFetch({ plan: url => planWith(url.searchParams.get('targetEnvironmentId') ? EXISTING_SAME : null) });
    renderDialog();
    fireEvent.click(await screen.findByRole('radio', { name: /prod/ }));
    const summary = await screen.findByTestId('copy-summary');
    expect(summary.textContent).toContain('Nothing to copy');
    expect(summary.textContent).toContain('already runs the same image with the same settings');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Continue' }).disabled).toBe(true);
  });

  test('a copy the server refuses shows its reason', async () => {
    stubFetch({
      plan: url => (url.searchParams.get('targetEnvironmentId')
        ? Response.json({ error: 'This service has no image running yet. Deploy an image first.' }, { status: 409 })
        : planWith(null)),
    });
    renderDialog();
    fireEvent.click(await screen.findByRole('radio', { name: /prod/ }));
    expect(await screen.findByText('This service has no image running yet. Deploy an image first.')).toBeTruthy();
    expect(screen.queryByTestId('copy-summary')).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Continue' }).disabled).toBe(true);
  });
});

describe('readCopyIntent', () => {
  test('takes ids only', () => {
    expect(readCopyIntent(`?copyEnvironmentId=${DEV_ID}&copyServiceId=${API_DEV_ID}`)).toEqual({ sourceEnvironmentId: DEV_ID, serviceId: API_DEV_ID, targetServiceId: null });
    expect(readCopyIntent(`?copyEnvironmentId=${DEV_ID}&copyServiceId=${API_DEV_ID}&copyToServiceId=${API_PROD_ID}`))
      .toEqual({ sourceEnvironmentId: DEV_ID, serviceId: API_DEV_ID, targetServiceId: API_PROD_ID });
    expect(readCopyIntent('')).toBeNull();
    expect(readCopyIntent(`?copyEnvironmentId=${DEV_ID}`)).toBeNull();
    expect(readCopyIntent(`?copyEnvironmentId=${DEV_ID}&copyServiceId=${API_DEV_ID}x`)).toBeNull();
    expect(readCopyIntent('?copyEnvironmentId=dev&copyServiceId=api')).toBeNull();
    expect(readCopyIntent(`?copyEnvironmentId=${DEV_ID}&copyServiceId=${API_DEV_ID}&copyToServiceId=api-prod`)).toBeNull();
  });
});

describe('ServiceCopySection', () => {
  test('an address without a copy shows nothing and asks for nothing', async () => {
    const requests = stubFetch({ plan: () => planWith(EXISTING_DIFFERENT) });
    renderPage('');
    await waitFor(() => expect(requests.some(request => request.url.endsWith('/workspace'))).toBe(true));
    expect(screen.queryByTestId('service-copy')).toBeNull();
    expect(requests.some(request => request.url.includes('/copy-plan'))).toBe(false);
  });

  test('a service that exists here: settings first, then the image, each in its usual form and marked done once sent', async () => {
    const requests = stubFetch({ plan: () => planWith(EXISTING_DIFFERENT) });
    renderPage(`?copyEnvironmentId=${DEV_ID}&copyServiceId=${API_DEV_ID}&copyToServiceId=${API_PROD_ID}`);

    const panel = await screen.findByTestId('service-copy');
    // The copy is read again here, for this environment and that service: the address gave ids only.
    expect(requests.find(request => request.url.includes('/copy-plan'))!.url)
      .toBe(`/api/environments/${DEV_ID}/services/${API_DEV_ID}/copy-plan?targetEnvironmentId=${PROD.id}&targetServiceId=${API_PROD_ID}`);
    expect(within(panel).getByRole('heading', { level: 2 }).textContent).toBe('Copying api-dev from dev');
    expect(screen.getAllByTestId('service-copy-step').map(item => item.getAttribute('data-step'))).toEqual(['settings', 'image']);
    expect(step('settings').textContent).toContain('1. Update settings');
    expect(step('settings').textContent).toContain('CPU: 1 to 2, Memory: 512Mi to 1Gi');
    expect(step('image').textContent).toContain('2. Deploy image');
    expect(step('image').textContent).toContain(IMAGE);
    expect(within(panel).getByTestId('service-copy-not-copied').textContent).toBe(settingsNotCopied(true).join(''));

    // Step 1: the service form of the service here, with only the copied settings replaced.
    await waitFor(() => expect(within(step('settings')).getByRole<HTMLButtonElement>('button', { name: 'Review settings' }).disabled).toBe(false));
    fireEvent.click(within(step('settings')).getByRole('button', { name: 'Review settings' }));
    expect(await screen.findByRole('heading', { name: /Edit api-prod/i })).toBeTruthy();
    expect(screen.getByTestId('service-copy-intro').textContent).toContain('Filled in from api-dev in dev');
    expect((screen.getByLabelText('CPU') as HTMLSelectElement).value).toBe('2');
    expect((screen.getByLabelText(/^Memory/) as HTMLSelectElement).value).toBe('1Gi');
    expect((screen.getByLabelText(/^Port/) as HTMLInputElement).value).toBe('8080');
    // Its own variable stays: variable values are not copied onto a service that exists.
    expect((screen.getByLabelText('Variable value 1') as HTMLInputElement).value).toBe('https://prod.internal.example');
    expect(writes(requests)).toEqual([]);

    fireEvent.submit(screen.getByRole('button', { name: 'Save changes' }).closest('form')!);
    await waitFor(() => expect(step('settings').getAttribute('data-done')).toBe('true'));
    expect(writes(requests).at(-1)).toMatchObject({
      url: `/api/environments/${PROD.id}/services`, method: 'POST',
      body: { name: 'api-prod', cpuPreset: '2', memoryPreset: '1Gi', port: 8080, env: [{ name: 'API_BASE', value: 'https://prod.internal.example' }] },
    });
    expect(step('image').getAttribute('data-done')).toBe('false');
    expect(screen.queryByTestId('service-copy-finished')).toBeNull();
    await waitFor(() => expect(screen.queryByRole('heading', { name: /Edit api-prod/i })).toBeNull());

    // Step 2: the deploy form for that service, with the copied image.
    fireEvent.click(within(step('image')).getByRole('button', { name: 'Review image' }));
    expect((await screen.findByLabelText(/^Image to deploy$/) as HTMLInputElement).value).toBe(IMAGE);
    expect(screen.queryByLabelText(/^Service name/)).toBeNull();
    const deploy = screen.getByRole('button', { name: 'Deploy' });
    await waitFor(() => expect(deploy.getAttribute('aria-disabled')).toBeNull());
    fireEvent.click(deploy);
    await waitFor(() => expect(step('image').getAttribute('data-done')).toBe('true'));
    expect(requests.find(request => request.url.endsWith('/deployments') && request.method === 'POST')?.body).toMatchObject({
      managedResourceId: API_PROD_ID, action: 'stage_image', image: IMAGE, confirmationText: IMAGE,
    });
    expect(screen.getByTestId('service-copy-finished')).toBeTruthy();
  });

  test('a new service: the deploy form filled in, then CPU always allocated on the service it created', async () => {
    let created = false;
    const spec = { ...NEW_SERVICE.newService!.spec, cpuAlwaysAllocated: true };
    const requests = stubFetch({
      plan: () => planWith({ ...NEW_SERVICE, newService: { spec, variables: ['LOG_LEVEL'] } }),
      managed: () => (created
        ? [API_PROD, { ...API_PROD, id: CREATED_ID, name: 'api-prod-2', spec: { ...NEW_SERVICE.newService!.spec, name: 'api-prod-2' } }]
        : [API_PROD]),
    });
    renderPage(`?copyEnvironmentId=${DEV_ID}&copyServiceId=${API_DEV_ID}`);

    await screen.findByTestId('service-copy');
    expect(requests.find(request => request.url.includes('/copy-plan'))!.url).toContain(`targetEnvironmentId=${PROD.id}&targetServiceId=new`);
    expect(screen.getAllByTestId('service-copy-step').map(item => item.getAttribute('data-step'))).toEqual(['create', 'cpu']);
    expect(within(step('cpu')).getByRole<HTMLButtonElement>('button', { name: 'Review setting' }).disabled).toBe(true);
    expect(within(step('cpu')).getByTestId('service-copy-step-reason').textContent).toBe('Create the service first.');

    fireEvent.click(within(step('create')).getByRole('button', { name: 'Review new service' }));
    expect((await screen.findByLabelText(/^Image to deploy$/) as HTMLInputElement).value).toBe(IMAGE);
    expect(screen.getAllByTestId('service-copy-intro').at(-1)!.textContent).toContain('Filled in from api-dev in dev');
    expect((screen.getByLabelText(/^Service name/) as HTMLInputElement).value).toBe('api-prod');
    expect((screen.getByLabelText(/^Port/) as HTMLInputElement).value).toBe('4000');
    expect((screen.getByLabelText('CPU') as HTMLSelectElement).value).toBe('2');
    expect((screen.getByLabelText(/^Memory/) as HTMLSelectElement).value).toBe('1Gi');
    expect((screen.getByLabelText(/^Minimum instances/) as HTMLInputElement).value).toBe('1');
    expect((screen.getByLabelText(/^Maximum instances/) as HTMLInputElement).value).toBe('4');
    expect((screen.getByLabelText('Variable name 1') as HTMLInputElement).value).toBe('LOG_LEVEL');
    expect((screen.getByLabelText('Variable value 1') as HTMLInputElement).value).toBe('debug');
    expect(writes(requests)).toEqual([]);

    const deploy = screen.getByRole('button', { name: 'Deploy' });
    await waitFor(() => expect(deploy.getAttribute('aria-disabled')).toBeNull());
    created = true;
    fireEvent.click(deploy);
    await waitFor(() => expect(step('create').getAttribute('data-done')).toBe('true'));
    expect(writes(requests).at(-1)!.body).toMatchObject({
      name: 'api-prod', port: 4000, cpuPreset: '2', memoryPreset: '1Gi',
      firstImage: { image: IMAGE, confirmationText: IMAGE },
    });
    // A reload now finds the service that exists, not a second new one.
    expect(window.location.search).toBe(`?copyEnvironmentId=${DEV_ID}&copyServiceId=${API_DEV_ID}&copyToServiceId=${CREATED_ID}`);

    // The second step opens the service form of the new service with the setting on.
    await waitFor(() => expect(within(step('cpu')).getByRole<HTMLButtonElement>('button', { name: 'Review setting' }).disabled).toBe(false));
    fireEvent.click(within(step('cpu')).getByRole('button', { name: 'Review setting' }));
    expect(await screen.findByRole('heading', { name: /Edit api-prod-2/i })).toBeTruthy();
    expect(within(screen.getByTestId('cpu-always-allocated')).getByRole<HTMLInputElement>('checkbox').checked).toBe(true);
    fireEvent.submit(screen.getByRole('button', { name: 'Save changes' }).closest('form')!);
    await waitFor(() => expect(step('cpu').getAttribute('data-done')).toBe('true'));
    expect(writes(requests).at(-1)!.body).toMatchObject({ name: 'api-prod-2', cpuAlwaysAllocated: true });
    expect(screen.getByTestId('service-copy-finished')).toBeTruthy();
  });

  test('nothing differs: says so, offers no step, and Done takes the copy out of the address', async () => {
    const requests = stubFetch({ plan: () => planWith(EXISTING_SAME) });
    renderPage(`?copyEnvironmentId=${DEV_ID}&copyServiceId=${API_DEV_ID}&copyToServiceId=${API_PROD_ID}`);
    const panel = await screen.findByTestId('service-copy');
    expect(panel.textContent).toContain('Nothing to copy');
    expect(screen.queryByTestId('service-copy-step')).toBeNull();
    fireEvent.click(within(panel).getByRole('button', { name: 'Done' }));
    expect(screen.queryByTestId('service-copy')).toBeNull();
    expect(window.location.search).toBe('');
    expect(writes(requests)).toEqual([]);
  });

  test('a copy the server refuses shows its reason and no step', async () => {
    stubFetch({ plan: () => Response.json({ error: 'Copying between Google Cloud projects is not supported yet.' }, { status: 409 }) });
    renderPage(`?copyEnvironmentId=${DEV_ID}&copyServiceId=${API_DEV_ID}`);
    const panel = await screen.findByTestId('service-copy');
    expect(panel.textContent).toContain('This copy cannot be made');
    expect(panel.textContent).toContain('Copying between Google Cloud projects is not supported yet.');
    expect(screen.queryByTestId('service-copy-step')).toBeNull();
  });

  test('a disconnected project keeps every step closed with the reason', async () => {
    stubFetch({ plan: () => planWith(EXISTING_DIFFERENT) });
    renderPage(`?copyEnvironmentId=${DEV_ID}&copyServiceId=${API_DEV_ID}&copyToServiceId=${API_PROD_ID}`, { disconnected: true });
    await screen.findByTestId('service-copy');
    for (const id of ['settings', 'image']) {
      expect(within(step(id)).getByRole<HTMLButtonElement>('button').disabled).toBe(true);
      expect(within(step(id)).getByTestId('service-copy-step-reason').textContent).toBe('Reconnect this project before copying into it.');
    }
  });
});
