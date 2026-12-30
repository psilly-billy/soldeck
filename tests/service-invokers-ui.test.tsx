// @vitest-environment jsdom
/**
 * "Services that may call it": chosen in a service's Settings from the other services Soldeck
 * created in the environment, and shown on the Service page with the variable callers read.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { WorkspaceValue } from '../apps/web/src/components/workspace/workspace-context';
import type { WorkspaceResource } from '../apps/web/src/components/workspace/model';

const workspaceState: { current: WorkspaceValue } = { current: null as unknown as WorkspaceValue };

vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({
  useWorkspace: () => workspaceState.current,
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => <a href={href} {...props}>{children}</a>,
}));

import { ResourceFormSheet } from '../apps/web/src/components/workspace/resource-form-sheet';
import { ProjectAccessProvider, resetProjectAccessCache } from '../apps/web/src/components/project-access';
import { PRIVATE_CALLS_NOTE } from '../packages/core/src/private-service-calls';
import { accessAnswer, allBut, deniedReason } from './project-access-fixtures';
import { ServiceDetail } from '../apps/web/src/components/services/service-detail';

const specOf = (name: string, spec: Record<string, unknown> = {}) => ({
  name, port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 3, computeDriver: 'cloud_run', ingress: 'public', ...spec,
});

function managed(name: string, spec: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  return {
    id: `svc-${name}`, organizationId: 'org-1', environmentId: 'env-1', resourceType: 'service', name, computeDriver: 'cloud_run',
    consoleUrl: null, status: 'healthy', spec: specOf(name, spec), createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
    ...extra,
  } as unknown as WorkspaceResource['managed'] & object;
}

/** What the signed-in account may do in the project: everything unless `granted` says otherwise. */
function access(granted?: string[]) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) =>
    String(input).includes('/access') ? Response.json(accessAnswer({ granted, projectId: 'p' })) : Response.json({})));
}

function renderForm(spec: Record<string, unknown>) {
  const worker = managed('shop-worker', spec);
  const resource: WorkspaceResource = {
    key: 'managed:svc-shop-worker', id: 'svc-shop-worker', origin: 'managed', kind: 'service', name: 'shop-worker', region: 'us-central1',
    status: 'healthy', statusLabel: 'Live', tone: 'success', provisioned: true, busy: false, lastError: null, consoleUrl: null,
    managed: worker, updatedAt: '2026-12-01T00:00:00.000Z',
  };
  const saveResource = vi.fn(async (_kind: string, _spec: Record<string, unknown>) => {});
  workspaceState.current = {
    target: { id: 'target-1', organizationId: 'org-1', projectId: 'p', displayName: 'P', defaultRegion: 'us-central1', status: 'healthy', diagnostics: [] },
    environment: { id: 'env-1', organizationId: 'org-1', applicationId: 'app-1', cloudTargetId: 'target-1', name: 'dev', protectionTier: 'standard' },
    protectedEnvironment: false,
    managed: [worker, managed('shop-api'), managed('adopted-svc', {}, { adoption: { identity: { region: 'us-central1', nativeName: 'adopted-svc' } } })],
    external: [], locked: false, lockReason: null, saveResource, closeForm: vi.fn(), liveDatabaseStates: {},
    form: { kind: 'service', resource },
  } as unknown as WorkspaceValue;
  render(<ProjectAccessProvider cloudTargetId="target-1" project="P"><ResourceFormSheet /></ProjectAccessProvider>);
  return saveResource;
}

function submit() {
  fireEvent.submit(screen.getByRole('button', { name: /Create Service|Save changes/ }).closest('form')!);
}

beforeEach(() => {
  if (!HTMLElement.prototype.scrollTo) HTMLElement.prototype.scrollTo = () => {};
});

afterEach(() => {
  cleanup();
  resetProjectAccessCache();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('Settings: services that may call a service', () => {
  beforeEach(() => access());

  test('cannot be changed without the permission to grant access to the service, and says why', async () => {
    access(allBut('run.services.setIamPolicy'));
    renderForm({});
    await waitFor(() => expect(screen.getByTestId('invokers-denied').textContent).toBe(deniedReason('run.services.setIamPolicy', 'P')));
    const group = screen.getByRole('group', { name: /Services that may call it/ });
    expect((within(group).getByRole('checkbox') as HTMLInputElement).disabled).toBe(true);
  });

  test('says, naming the caller, that it changes too and that its new revision gets the traffic (no pinning first)', async () => {
    renderForm({});
    expect(screen.queryByTestId('invokers-traffic-warning')).toBeNull();
    const group = screen.getByRole('group', { name: /Services that may call it/ });
    await waitFor(() => expect((within(group).getByRole('checkbox') as HTMLInputElement).disabled).toBe(false));
    fireEvent.click(within(group).getByRole('checkbox'));
    const warning = screen.getByTestId('invokers-traffic-warning').textContent;
    expect(warning).toContain('Service shop-api gets the variable SOLDECK_SERVICE_URL_SHOP_WORKER');
    expect(warning).toContain('Once that revision is ready it gets the traffic, like a deploy of the same image');
    expect(warning).not.toContain('pin');
  });

  test('offers the other services Soldeck created here, not itself or an adopted one, and sends the choice', async () => {
    const saveResource = renderForm({});
    const group = screen.getByRole('group', { name: /Services that may call it/ });
    await waitFor(() => expect((within(group).getByRole('checkbox') as HTMLInputElement).disabled).toBe(false));
    expect(within(group).getAllByRole('checkbox')).toHaveLength(1);
    expect(group.textContent).toContain('shop-api');
    expect(group.textContent).not.toMatch(/shop-worker|adopted-svc/);
    expect(group.textContent).toContain('SOLDECK_SERVICE_URL_SHOP_WORKER');
    fireEvent.click(within(group).getByRole('checkbox'));
    submit();
    await waitFor(() => expect(saveResource).toHaveBeenCalledTimes(1));
    expect(saveResource.mock.calls[0][1]).toMatchObject({ invokers: ['shop-api'] });
  });

  test('keeps the callers on an unrelated edit and when the service becomes Internal', async () => {
    const saveResource = renderForm({ invokers: ['shop-api'] });
    fireEvent.change(screen.getByLabelText(/^Maximum instances/), { target: { value: '5' } });
    submit();
    await waitFor(() => expect(saveResource).toHaveBeenCalledTimes(1));
    expect(saveResource.mock.calls[0][1]).toMatchObject({ invokers: ['shop-api'], maxInstances: 5 });

    const reach = screen.getByRole('group', { name: 'Who can reach it' });
    fireEvent.click(within(reach).getByRole('radio', { name: /^Internal/ }));
    const group = screen.getByRole('group', { name: /Services that may call it/ });
    expect((within(group).getByRole('checkbox') as HTMLInputElement).checked).toBe(true);
    expect((within(group).getByRole('checkbox') as HTMLInputElement).disabled).toBe(false);
    expect(screen.getByTestId('invokers-private-note').textContent).toBe(PRIVATE_CALLS_NOTE);
    submit();
    await waitFor(() => expect(saveResource).toHaveBeenCalledTimes(2));
    expect(saveResource.mock.calls[1][1]).toMatchObject({ ingress: 'private', invokers: ['shop-api'] });
  });
});

function renderPage(spec: Record<string, unknown>, appliedSpec: Record<string, unknown> | null) {
  render(
    <ServiceDetail
      origin="managed" resourceId="svc-w" serviceName="shop-worker" region="us-central1" lastKnownStatus="healthy"
      consoleUrl="https://console.cloud.google.com/run/detail/us-central1/shop-worker" provisioned={true} disconnected={false} observeBaseUrl="/api/environments/env-1/observe?resourceId=svc-w"
      target={{ id: 'tgt-1', projectId: 'demo-proj', displayName: 'Demo' }}
      environment={{ id: 'env-1', name: 'default', protectionTier: 'standard', applicationName: 'demo-proj' }}
      managedSpec={spec} appliedSpec={appliedSpec}
    />,
  );
}

test('the Service page names the services that may call it and the variable they read', async () => {
  stubService();
  const spec = specOf('shop-worker', { invokers: ['shop-api'] });
  renderPage(spec, spec);
  const callers = await screen.findByTestId('service-callers');
  expect(callers.textContent).toContain('shop-api');
  expect(callers.textContent).toContain('SOLDECK_SERVICE_URL_SHOP_WORKER');
  expect(callers.textContent).toMatch(/Cloud Run invoker role on this service only/);
  expect(screen.queryByTestId('service-callers-pending')).toBeNull();
});

test('the Service page states a permission only once it is applied, and says which ones are pending', async () => {
  stubService();
  renderPage(specOf('shop-worker', { invokers: ['new-caller', 'shop-api'] }), specOf('shop-worker', { invokers: ['old-caller', 'shop-api'] }));
  const callers = await screen.findByTestId('service-callers');
  expect(callers.querySelector('.font-mono')?.textContent).toBe('shop-api');
  expect(screen.getByTestId('service-callers-pending').textContent)
    .toBe('Pending: new-caller is chosen but may not call it yet. The permission is granted when the change is applied.');
  expect(screen.getByTestId('service-callers-leaving').textContent).toContain('old-caller may still call it until the change is applied');
  cleanup();
  // Never applied: nothing is granted yet.
  renderPage(specOf('shop-worker', { invokers: ['shop-api'] }), null);
  expect((await screen.findByTestId('service-callers')).textContent).not.toMatch(/has the Cloud Run invoker role/);
  expect(screen.getByTestId('service-callers-pending').textContent).toContain('shop-api is chosen but may not call it yet');
});

function stubService() {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/deployments')) return Response.json({ deployments: [], sources: [] });
    if (url.includes('/observability')) return Response.json({ requestStatus: 'no_data', latencyStatus: 'no_data', revisions: [], entries: [] });
    return Response.json({
      resourceId: 'svc-w', resourceType: 'service', nativeName: 'shop-worker', region: 'us-central1', ownership: 'managed',
      liveStatus: 'ready', observedAt: '2026-12-01T10:00:00.000Z',
      serviceOverview: {
        ingress: 'INGRESS_TRAFFIC_ALL',
        authentication: { state: 'authenticated', evidence: 'direct_service_policy', allUsersInvoker: false, detail: 'No public grant.' },
        conditions: [], desiredTraffic: [], effectiveTraffic: [],
      },
      revisionsOrExecutions: [], logs: [],
    });
  }));
}

describe('the variables that get the service\'s own address (set by a Blueprint)', () => {
  beforeEach(() => access());

  test('Settings shows them read-only, never sends them, and refuses a plain variable of the same name', async () => {
    const saveResource = renderForm({ ownUrlEnv: ['N8N_EDITOR_BASE_URL', 'N8N_WEBHOOK_URL'] });
    expect(screen.getByTestId('own-url-env').textContent).toContain('N8N_EDITOR_BASE_URL, N8N_WEBHOOK_URL');
    submit();
    await waitFor(() => expect(saveResource).toHaveBeenCalledTimes(1));
    // Left out: the server keeps the stored names.
    expect(saveResource.mock.calls[0][1]).not.toHaveProperty('ownUrlEnv');

    fireEvent.click(screen.getByRole('button', { name: /Add variable/ }));
    fireEvent.change(screen.getAllByLabelText(/Variable name/).at(-1)!, { target: { value: 'N8N_WEBHOOK_URL' } });
    fireEvent.change(screen.getAllByLabelText(/Variable value/).at(-1)!, { target: { value: 'https://example.com' } });
    submit();
    expect(await screen.findByText(/Soldeck sets N8N_WEBHOOK_URL to this service's own address/)).toBeTruthy();
    expect(saveResource).toHaveBeenCalledTimes(1);
  });

  test('the Service page lists them with the address they hold', async () => {
    stubService();
    const spec = specOf('shop-worker', { ownUrlEnv: ['N8N_WEBHOOK_URL'] });
    renderPage(spec, spec);
    const own = await screen.findByTestId('service-own-url-env');
    expect(own.textContent).toContain('N8N_WEBHOOK_URL');
    expect(own.textContent).toContain('https://shop-worker-<project number>.<region>.run.app');
  });
});
