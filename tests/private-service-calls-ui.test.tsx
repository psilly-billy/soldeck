// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { ManagedResource } from '../packages/core/src/index';
import { PRIVATE_CALLS_NOTE, serviceCallsArePrivate } from '../packages/core/src/private-service-calls';
import type { WorkspaceValue } from '../apps/web/src/components/workspace/workspace-context';
import type { WorkspaceResource } from '../apps/web/src/components/workspace/model';
import { ENV_ID, PROJECT, makeWorkspace, stubBrowserApis } from './detail-workspace-fixtures';
import { accessAnswer, allBut, deniedReason } from './project-access-fixtures';

const workspaceState: { current: WorkspaceValue } = { current: null as unknown as WorkspaceValue };

vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({
  useWorkspace: () => workspaceState.current,
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => <a href={href} {...props}>{children}</a>,
}));

import { ResourceFormSheet } from '../apps/web/src/components/workspace/resource-form-sheet';
import { ResourceMap } from '../apps/web/src/components/workspace/resource-map-tab';
import { buildResourceMap } from '../apps/web/src/components/workspace/resource-map-model';
import { ProjectAccessProvider, resetProjectAccessCache } from '../apps/web/src/components/project-access';
import { buildSpec, initialValues, validate } from '../apps/web/src/components/workspace/resource-form-model';
import { ServiceAccessPanel } from '../apps/web/src/components/services/service-access-panel';

function serviceSpec(name: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name,
    port: 8080,
    cpuPreset: '1',
    memoryPreset: '512Mi',
    minInstances: 0,
    maxInstances: 3,
    computeDriver: 'cloud_run',
    ingress: 'public',
    ...overrides,
  };
}

function makeManagedService(id: string, name: string, specOverrides: Record<string, unknown> = {}, appliedOverrides?: Record<string, unknown>): ManagedResource {
  const spec = serviceSpec(name, specOverrides);
  const appliedSpec = appliedOverrides ? serviceSpec(name, appliedOverrides) : spec;
  return {
    id,
    organizationId: 'org-1',
    environmentId: ENV_ID,
    resourceType: 'service',
    name,
    computeDriver: 'cloud_run',
    consoleUrl: null,
    status: 'healthy',
    spec,
    appliedSpec,
    appliedTopology: {},
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T01:00:00.000Z',
  };
}

function makeWorkspaceService(managed: ManagedResource): WorkspaceResource {
  return {
    key: `managed:${managed.id}`,
    id: managed.id,
    origin: 'managed',
    kind: 'service',
    name: managed.name,
    region: 'us-central1',
    status: 'healthy',
    statusLabel: 'Live',
    tone: 'success',
    provisioned: true,
    busy: false,
    lastError: null,
    consoleUrl: null,
    managed,
    updatedAt: managed.updatedAt,
  };
}

function stubAccess(granted?: string[]) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) =>
    String(input).includes('/access') ? Response.json(accessAnswer({ granted, projectId: PROJECT.projectId })) : Response.json({})));
}

function renderServiceForm(specOverrides: Record<string, unknown> = {}, otherServices = ['shop-api']) {
  const targetService = makeManagedService('svc-worker', 'shop-worker', specOverrides);
  const peers = otherServices.map((name, index) => makeManagedService(`svc-peer-${index}`, name));
  const resource = makeWorkspaceService(targetService);
  const saveResource = vi.fn(async () => {});
  const closeForm = vi.fn();
  workspaceState.current = makeWorkspace({
    protectedEnvironment: false,
    environment: {
      id: ENV_ID,
      organizationId: 'org-1',
      applicationId: 'app-1',
      cloudTargetId: PROJECT.id,
      name: 'prod',
      protectionTier: 'standard',
    },
    managed: [targetService, ...peers],
    resources: [resource, ...peers.map(makeWorkspaceService)],
    saveResource,
    closeForm,
    form: { kind: 'service', resource },
  });
  render(
    <ProjectAccessProvider cloudTargetId={PROJECT.id} project="Test Project">
      <ResourceFormSheet />
    </ProjectAccessProvider>,
  );
  return saveResource;
}

function submitForm() {
  fireEvent.submit(screen.getByRole('button', { name: /Create Service|Save changes/i }).closest('form')!);
}

beforeEach(() => {
  stubBrowserApis();
  if (!HTMLElement.prototype.scrollTo) {
    HTMLElement.prototype.scrollTo = () => {};
  }
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  resetProjectAccessCache();
});

describe('Private service calls: form model and validation', () => {
  test('sends invokers when exposure is internal and preserves serviceCallsArePrivate', () => {
    const spec = buildSpec('service', {
      ...initialValues(),
      name: 'internal-worker',
      exposure: 'internal',
      invokers: ['shop-api', 'orders-api'],
    });
    expect(spec).toMatchObject({
      name: 'internal-worker',
      ingress: 'private',
      invokers: ['shop-api', 'orders-api'],
      domains: [],
      domainsOnly: false,
    });
    expect(serviceCallsArePrivate(spec)).toBe(true);
    expect(validate('service', {
      ...initialValues(),
      name: 'internal-worker',
      exposure: 'internal',
      invokers: ['shop-api'],
    })).toBeNull();
  });

  test('still refuses callers on a service set to answer only on its domains', () => {
    const values = {
      ...initialValues(),
      name: 'web',
      exposure: 'authenticated' as const,
      domains: 'app.example.com',
      domainsOnly: true,
      invokers: ['shop-api'],
    };
    expect(validate('service', values)).toBe(
      'A service that other services may call cannot answer only on its domains, because callers use its run.app address.',
    );
  });
});

describe('Private service calls: service form', () => {
  beforeEach(() => stubAccess());

  test('keeps the callers list and field enabled when Internal is chosen and submits invokers with private ingress', async () => {
    const saveResource = renderServiceForm({ invokers: ['shop-api'] });

    const callersGroup = screen.getByRole('group', { name: /Services that may call it/ });
    const callerCheckbox = within(callersGroup).getByRole('checkbox', { name: /shop-api/ }) as HTMLInputElement;
    await waitFor(() => expect(callerCheckbox.disabled).toBe(false));
    expect(callerCheckbox.checked).toBe(true);
    expect(screen.queryByTestId('invokers-private-note')).toBeNull();

    // Switch to Internal: callers stay checked, field stays enabled, and the private-calls note appears.
    const reach = screen.getByRole('group', { name: 'Who can reach it' });
    fireEvent.click(within(reach).getByRole('radio', { name: /^Internal/ }));

    const callersAfter = screen.getByRole('group', { name: /Services that may call it/ });
    const checkboxAfter = within(callersAfter).getByRole('checkbox', { name: /shop-api/ }) as HTMLInputElement;
    expect(checkboxAfter.checked).toBe(true);
    expect(checkboxAfter.disabled).toBe(false);
    expect(screen.getByTestId('invokers-private-note').textContent).toBe(PRIVATE_CALLS_NOTE);

    submitForm();
    await waitFor(() => expect(saveResource).toHaveBeenCalledTimes(1));
    expect(saveResource.mock.calls[0]).toEqual([
      'service',
      expect.objectContaining({
        name: 'shop-worker',
        ingress: 'private',
        invokers: ['shop-api'],
      }),
    ]);
  });

  test('shows the private-calls note only when the service is Internal and has at least one caller', async () => {
    renderServiceForm({ ingress: 'private' });

    const callersGroup = screen.getByRole('group', { name: /Services that may call it/ });
    const callerCheckbox = within(callersGroup).getByRole('checkbox', { name: /shop-api/ }) as HTMLInputElement;
    await waitFor(() => expect(callerCheckbox.disabled).toBe(false));

    // Internal with no callers: note is hidden.
    expect(screen.queryByTestId('invokers-private-note')).toBeNull();

    // Internal with a caller: note appears.
    fireEvent.click(callerCheckbox);
    expect(screen.getByTestId('invokers-private-note').textContent).toBe(PRIVATE_CALLS_NOTE);

    // Switch to Authenticated with caller still selected: note disappears.
    const reach = screen.getByRole('group', { name: 'Who can reach it' });
    fireEvent.click(within(reach).getByRole('radio', { name: /^Authenticated/ }));
    expect(screen.queryByTestId('invokers-private-note')).toBeNull();

    // Switch back to Internal and uncheck caller: note disappears again.
    fireEvent.click(within(reach).getByRole('radio', { name: /^Internal/ }));
    expect(screen.getByTestId('invokers-private-note').textContent).toBe(PRIVATE_CALLS_NOTE);
    fireEvent.click(callerCheckbox);
    expect(screen.queryByTestId('invokers-private-note')).toBeNull();
  });

  test('disables Only answer on these domains when a caller is chosen on an Authenticated service', async () => {
    renderServiceForm({ domains: ['app.example.com'] });
    const domainsOnly = screen.getByTestId('service-domains-only') as HTMLInputElement;
    const callersGroup = screen.getByRole('group', { name: /Services that may call it/ });
    const callerCheckbox = within(callersGroup).getByRole('checkbox', { name: /shop-api/ }) as HTMLInputElement;
    await waitFor(() => expect(callerCheckbox.disabled).toBe(false));
    expect(domainsOnly.disabled).toBe(false);

    fireEvent.click(callerCheckbox);
    expect(domainsOnly.disabled).toBe(true);
    expect(screen.getByTestId('domains-only-reason').textContent).toContain('those callers use its run.app address');
  });

  test('keeps the callers field visible and disabled with the permission reason on an Internal service without setIamPolicy', async () => {
    stubAccess(allBut('run.services.setIamPolicy'));
    renderServiceForm({ ingress: 'private' });

    await waitFor(() =>
      expect(screen.getByTestId('invokers-denied').textContent).toBe(deniedReason('run.services.setIamPolicy', 'Test Project')),
    );
    const callersGroup = screen.getByRole('group', { name: /Services that may call it/ });
    expect((within(callersGroup).getByRole('checkbox', { name: /shop-api/ }) as HTMLInputElement).disabled).toBe(true);
  });
});

describe('Private service calls: service page and resource map', () => {
  test('ServiceAccessPanel shows callers on an Internal service and notes the private network', () => {
    const internalSpec = serviceSpec('shop-worker', { ingress: 'private', invokers: ['shop-api'] });
    render(
      <ServiceAccessPanel
        origin="managed"
        isAdopted={false}
        managedSpec={internalSpec}
        appliedSpec={internalSpec}
        overview={{
          ingress: 'INGRESS_TRAFFIC_INTERNAL_ONLY',
          authentication: { state: 'authentication_required', evidence: 'direct_service_policy', allUsersInvoker: false, detail: 'IAM required.' },
          conditions: [],
          desiredTraffic: [],
          effectiveTraffic: [],
        }}
        serviceName="shop-worker"
      />,
    );

    const callers = screen.getByTestId('service-callers');
    expect(callers.textContent).toContain('shop-api');
    expect(callers.textContent).toContain('SOLDECK_SERVICE_URL_SHOP_WORKER');
    expect(callers.textContent).toContain("Calls travel over the environment's private network.");
  });

  test('resource map draws service calls and distinguishes private network calls from internet calls', () => {
    const caller = makeManagedService('svc-api', 'shop-api', { ingress: 'public' });
    const internalTarget = makeManagedService('svc-private', 'billing-worker', { ingress: 'private', invokers: ['shop-api'] });
    const publicTarget = makeManagedService('svc-public', 'public-helper', { ingress: 'public', invokers: ['shop-api'] });

    const map = buildResourceMap({
      managed: [caller, internalTarget, publicTarget],
      external: [],
      changes: [],
      environmentId: ENV_ID,
      targetId: PROJECT.id,
      projectId: PROJECT.projectId,
      region: 'us-central1',
    });

    expect(map.connections).toEqual(expect.arrayContaining([
      {
        from: 'managed:svc-api',
        to: 'managed:svc-private',
        label: 'Calls service (private network)',
        evidence: 'Applied configuration',
        privateNetwork: true,
      },
      {
        from: 'managed:svc-api',
        to: 'managed:svc-public',
        label: 'Calls service',
        evidence: 'Applied configuration',
      },
    ]));

    const { container } = render(
      <ResourceMap
        map={map}
        environment="prod"
        environmentId={ENV_ID}
        ready
        lastSyncedAt={null}
        syncing={false}
      />,
    );

    // Legend marks private network calls when present.
    expect(screen.getByTestId('resource-map-private-legend').textContent).toContain('Private network call');

    // SVG paths mark only the private call with data-private.
    const lines = Array.from(container.querySelectorAll('path.resource-map-line'));
    expect(lines.filter(line => line.getAttribute('data-private') === 'true')).toHaveLength(1);
    expect(lines.filter(line => !line.hasAttribute('data-private'))).toHaveLength(1);

    // Selected resource details show the Private badge and private network label on the private call only.
    const details = screen.getByRole('complementary', { name: 'Selected resource' });
    const privateButton = within(details).getByRole('button', {
      name: /Outgoing to billing-worker\. Calls service \(private network\)\. Applied configuration/,
    });
    expect(privateButton.getAttribute('data-private')).toBe('true');
    expect(privateButton.textContent).toContain('Private');

    const internetButton = within(details).getByRole('button', {
      name: /Outgoing to public-helper\. Calls service\. Applied configuration/,
    });
    expect(internetButton.hasAttribute('data-private')).toBe(false);
    expect(internetButton.textContent).not.toContain('Private');
  });
});
