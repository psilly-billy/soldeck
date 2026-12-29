// @vitest-environment jsdom
/**
 * Pub/Sub topics in the UI: create/edit form (permission gate, limits, path validation, posted
 * spec), list entry and menu, detail page (saved spec and waiting state), and topic variables
 * shown on a service's Access & networking panel.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { ManagedResource } from '../packages/core/src/managed-resources';
import type { WorkspaceValue } from '../apps/web/src/components/workspace/workspace-context';
import type { WorkspaceResource } from '../apps/web/src/components/workspace/model';

const workspaceState: { current: WorkspaceValue } = { current: null as unknown as WorkspaceValue };

vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({
  useWorkspace: () => workspaceState.current,
}));
vi.mock('@/components/workspace/workspace-context', () => ({
  useWorkspace: () => workspaceState.current,
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => <a href={href} {...props}>{children}</a>,
}));
vi.mock('../apps/web/node_modules/next/navigation.js', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), back: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/topics/managed/topic-1',
  useSearchParams: () => new URLSearchParams(),
}));

import { ResourceFormSheet } from '../apps/web/src/components/workspace/resource-form-sheet';
import { ProjectAccessProvider, resetProjectAccessCache } from '../apps/web/src/components/project-access';
import { ResourcesTab } from '../apps/web/src/components/workspace/resources-tab';
import { NewResourceMenu } from '../apps/web/src/components/workspace/new-resource-menu';
import { TopicDetailView } from '../apps/web/src/components/topics/topic-detail';
import {
  buildTopicSpec,
  countEnvironmentTopics,
  initialTopicValues,
  parseTopicFormValues,
  topicWorkloadVariables,
} from '../apps/web/src/components/topics/topic-form-model';
import { ServiceAccessPanel } from '../apps/web/src/components/services/service-access-panel';
import { PUBSUB_TOPIC_PERMISSION } from '../packages/core/src/gcp-permissions';
import { accessAnswer, allBut, deniedReason } from './project-access-fixtures';

function managedRow(
  resourceType: ManagedResource['resourceType'],
  name: string,
  spec: Record<string, unknown> = {},
  extra: Partial<ManagedResource> = {},
): ManagedResource {
  return {
    id: `${resourceType}-${name}`,
    organizationId: 'org-1',
    environmentId: 'env-1',
    resourceType,
    name,
    computeDriver: resourceType === 'service' || resourceType === 'job' ? 'cloud_run' : null,
    consoleUrl: resourceType === 'topic' ? `https://console.cloud.google.com/cloudpubsub/topic/detail/${name}?project=p` : null,
    status: 'healthy',
    spec: { name, ...spec },
    appliedSpec: { name, ...spec },
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...extra,
  } as ManagedResource;
}

function topicWorkspaceRow(managed: ManagedResource, extra: Partial<WorkspaceResource> = {}): WorkspaceResource {
  return {
    key: `managed:${managed.id}`,
    id: managed.id,
    origin: 'managed',
    kind: 'topic',
    name: managed.name,
    region: 'us-central1',
    status: managed.status,
    statusLabel: managed.status === 'healthy' ? 'Healthy' : 'Not deployed',
    tone: managed.status === 'healthy' ? 'success' : 'neutral',
    provisioned: managed.status === 'healthy',
    busy: false,
    lastError: null,
    consoleUrl: managed.consoleUrl,
    managed,
    updatedAt: managed.updatedAt,
    ...extra,
  };
}

function stubAccess(granted?: string[]) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) =>
    String(input).includes('/access') ? Response.json(accessAnswer({ granted, projectId: 'p' })) : Response.json({})));
}

function setWorkspace(overrides: Partial<WorkspaceValue> = {}) {
  const saveResource = vi.fn(async (_kind: string, _spec: Record<string, unknown>) => ({}));
  const openForm = vi.fn();
  const askRemove = vi.fn();
  const closeForm = vi.fn();
  const refresh = vi.fn(async () => {});
  workspaceState.current = {
    target: { id: 'target-1', organizationId: 'org-1', projectId: 'p', displayName: 'P', defaultRegion: 'us-central1', status: 'healthy', diagnostics: [] },
    environment: { id: 'env-1', organizationId: 'org-1', applicationId: 'app-1', cloudTargetId: 'target-1', name: 'dev', protectionTier: 'standard' },
    protectedEnvironment: false,
    ready: true,
    loadError: '',
    resources: [],
    unassignedResources: [],
    allResources: [],
    managed: [],
    external: [],
    changes: [],
    ownershipChanges: [],
    deployments: [],
    deploymentSources: [],
    teardowns: [],
    operations: [],
    audits: [],
    auditEntries: [],
    liveItems: [],
    activeItems: [],
    locked: false,
    lockReason: null,
    syncing: false,
    auditing: false,
    saveResource,
    removeResource: vi.fn(async () => ({})),
    afterResourceRemoved: vi.fn(),
    runOperation: vi.fn(async () => ({} as never)),
    confirmLiveItem: vi.fn(async () => {}),
    requestTeardown: vi.fn(async () => {}),
    resourceName: vi.fn(),
    toasts: [],
    notify: vi.fn(),
    dismissToast: vi.fn(),
    tab: 'resources',
    setTab: vi.fn(),
    resourceKind: 'all',
    setResourceKind: vi.fn(),
    mapView: 'diagram',
    setMapView: vi.fn(),
    settingsFocus: null,
    openResources: vi.fn(),
    openMap: vi.fn(),
    openSettings: vi.fn(),
    form: null,
    openForm,
    closeForm,
    rotating: null,
    rotate: vi.fn(),
    removing: null,
    removeOptions: null,
    askRemove,
    adopting: null,
    openAdopt: vi.fn(),
    releasing: null,
    openRelease: vi.fn(),
    openActivity: vi.fn(),
    activityFocus: null,
    liveDatabaseStates: {},
    reportDatabaseState: vi.fn(),
    refresh,
    sync: vi.fn(async () => {}),
    runAudit: vi.fn(async () => {}),
    inventoryReady: true,
    inventoryError: '',
    refreshInventory: vi.fn(async () => {}),
    lastSyncedAt: null,
    architecture: null,
    ...overrides,
  } as WorkspaceValue;
  return { saveResource, openForm, askRemove, closeForm, refresh };
}

function submitTopicForm() {
  fireEvent.submit(screen.getByRole('button', { name: /Create Topic|Save changes/ }).closest('form')!);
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

describe('topic form model', () => {
  test('builds a sorted, deduplicated spec and omits empty lists and the default / path', () => {
    expect(buildTopicSpec({
      name: 'orders',
      publishers: ['worker', 'api', 'worker'],
      push: [{ service: 'web', path: '/' }, { service: 'billing', path: '/events' }],
      pullers: [],
    })).toEqual({
      name: 'orders',
      publishers: ['api', 'worker'],
      push: [{ service: 'billing', path: '/events' }, { service: 'web' }],
    });
  });

  test('validates names, paths, and list limits with the server messages', () => {
    expect(parseTopicFormValues({ name: 'ab', publishers: [], push: [], pullers: [] }))
      .toEqual({ problem: 'Use at least three characters for the topic name.' });
    expect(parseTopicFormValues({ name: 'goog-orders', publishers: [], push: [], pullers: [] }))
      .toEqual({ problem: 'Google Cloud does not accept topic names that start with "goog". Choose another name.' });
    expect(parseTopicFormValues({ name: 'orders', publishers: [], push: [{ service: 'web', path: 'no-slash' }], pullers: [] }))
      .toEqual({ problem: 'Enter a path that starts with / and has at most 200 characters, without ? or # or spaces.' });
    expect(parseTopicFormValues({ name: 'orders', publishers: [], push: [{ service: 'web', path: '/a?x=1' }], pullers: [] }))
      .toEqual({ problem: 'Enter a path that starts with / and has at most 200 characters, without ? or # or spaces.' });
    expect(parseTopicFormValues({
      name: 'orders',
      publishers: [],
      push: Array.from({ length: 6 }, (_, i) => ({ service: `svc-${i}`, path: '' })),
      pullers: [],
    })).toEqual({ problem: 'Choose up to 5 services, by name, that get each message.' });
  });

  test('maps initial values from an existing topic and computes workload variable assignments', () => {
    const row = topicWorkspaceRow(managedRow('topic', 'shop-orders', {
      publishers: ['api'],
      push: [{ service: 'web' }, { service: 'billing', path: '/hook' }],
      pullers: ['api', 'nightly'],
    }));
    const values = initialTopicValues(row);
    expect(values).toEqual({
      name: 'shop-orders',
      publishers: ['api'],
      push: [{ service: 'web', path: '' }, { service: 'billing', path: '/hook' }],
      pullers: ['api', 'nightly'],
    });
    expect(topicWorkloadVariables(values)).toEqual([
      { workload: 'api', variables: ['SOLDECK_TOPIC_SHOP_ORDERS', 'SOLDECK_SUBSCRIPTION_SHOP_ORDERS'] },
      { workload: 'nightly', variables: ['SOLDECK_SUBSCRIPTION_SHOP_ORDERS'] },
    ]);
    expect(countEnvironmentTopics([row.managed!])).toBe(1);
  });
});

describe('topic create and edit form', () => {
  test('disables the form with the exact permission sentence when PUBSUB_TOPIC_PERMISSION is missing', async () => {
    stubAccess(allBut(PUBSUB_TOPIC_PERMISSION));
    setWorkspace({
      managed: [managedRow('service', 'web')],
      form: { kind: 'topic' },
    });
    render(
      <ProjectAccessProvider cloudTargetId="target-1" project="P">
        <ResourceFormSheet />
      </ProjectAccessProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('topic-denied').textContent).toBe(deniedReason(PUBSUB_TOPIC_PERMISSION, 'P'));
    });
    expect((screen.getByLabelText(/^Name/) as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Create Topic' }) as HTMLButtonElement).disabled).toBe(true);
  });

  test('creates a topic with publishers, push targets with paths, and pullers, and shows variables, cost, and delivery settings', async () => {
    stubAccess();
    const { saveResource, closeForm } = setWorkspace({
      managed: [
        managedRow('service', 'shop-web'),
        managedRow('service', 'billing'),
        managedRow('job', 'nightly'),
      ],
      form: { kind: 'topic' },
    });
    render(
      <ProjectAccessProvider cloudTargetId="target-1" project="P">
        <ResourceFormSheet />
      </ProjectAccessProvider>,
    );

    const nameInput = await screen.findByLabelText(/^Name/) as HTMLInputElement;
    await waitFor(() => expect(nameInput.disabled).toBe(false));
    fireEvent.change(nameInput, { target: { value: 'orders' } });

    // Publishers: pick service and job
    const publishersGroup = screen.getByTestId('topic-publishers');
    fireEvent.click(within(publishersGroup).getByRole('checkbox', { name: /shop-web/ }));
    fireEvent.click(within(publishersGroup).getByRole('checkbox', { name: /nightly/ }));

    // Push targets: services only (job is not listed), set custom path on one and leave default on the other
    const pushGroup = screen.getByTestId('topic-push');
    expect(within(pushGroup).queryByRole('checkbox', { name: /nightly/ })).toBeNull();
    fireEvent.click(within(pushGroup).getByRole('checkbox', { name: /billing/ }));
    fireEvent.click(within(pushGroup).getByRole('checkbox', { name: /shop-web/ }));
    fireEvent.change(within(pushGroup).getByLabelText('Path for billing'), { target: { value: '/pubsub/orders' } });

    // Pullers: pick job
    const pullersGroup = screen.getByTestId('topic-pullers');
    fireEvent.click(within(pullersGroup).getByRole('checkbox', { name: /nightly/ }));

    // Variable summary, fixed delivery settings, and cost facts are visible
    const vars = screen.getByTestId('topic-variables-summary');
    expect(vars.textContent).toContain('SOLDECK_TOPIC_ORDERS');
    expect(vars.textContent).toContain('SOLDECK_SUBSCRIPTION_ORDERS');
    expect(vars.textContent).toContain('updated by the same change');
    expect(screen.getByTestId('topic-delivery-settings').textContent).toContain('60 seconds');
    expect(screen.getByTestId('topic-delivery-settings').textContent).toContain('7 days');
    expect(screen.getByTestId('topic-cost-line').textContent).toContain('No fixed charge');
    expect(screen.getByTestId('topic-cost-line').textContent).toContain('10 GB');
    expect(screen.getByTestId('topic-cost-line').textContent).toContain('$40 per TB');

    submitTopicForm();
    await waitFor(() => expect(saveResource).toHaveBeenCalledTimes(1));
    expect(saveResource).toHaveBeenCalledWith('topic', {
      name: 'orders',
      publishers: ['nightly', 'shop-web'],
      push: [{ service: 'billing', path: '/pubsub/orders' }, { service: 'shop-web' }],
      pullers: ['nightly'],
    });
    expect(closeForm).toHaveBeenCalledTimes(1);
  });

  test('validates push paths inline and blocks invalid submit', async () => {
    stubAccess();
    const { saveResource } = setWorkspace({
      managed: [managedRow('service', 'shop-web')],
      form: { kind: 'topic' },
    });
    render(
      <ProjectAccessProvider cloudTargetId="target-1" project="P">
        <ResourceFormSheet />
      </ProjectAccessProvider>,
    );

    const nameInput = await screen.findByLabelText(/^Name/) as HTMLInputElement;
    await waitFor(() => expect(nameInput.disabled).toBe(false));
    fireEvent.change(nameInput, { target: { value: 'orders' } });
    fireEvent.click(within(screen.getByTestId('topic-push')).getByRole('checkbox', { name: /shop-web/ }));
    fireEvent.change(screen.getByLabelText('Path for shop-web'), { target: { value: 'missing-slash' } });

    expect(screen.getByTestId('push-path-error-shop-web').textContent)
      .toBe('Enter a path that starts with / and has at most 200 characters, without ? or # or spaces.');

    submitTopicForm();
    expect(saveResource).not.toHaveBeenCalled();
  });

  test('enforces the 5-target push limit, 5-puller limit, and 20-topic environment limit', async () => {
    stubAccess();
    const sixServices = Array.from({ length: 6 }, (_, i) => managedRow('service', `svc-${i + 1}`));
    setWorkspace({
      managed: sixServices,
      form: { kind: 'topic' },
    });
    render(
      <ProjectAccessProvider cloudTargetId="target-1" project="P">
        <ResourceFormSheet />
      </ProjectAccessProvider>,
    );

    const pushGroup = await screen.findByTestId('topic-push');
    await waitFor(() => expect((within(pushGroup).getByRole('checkbox', { name: /svc-1/ }) as HTMLInputElement).disabled).toBe(false));
    for (let i = 1; i <= 5; i++) {
      fireEvent.click(within(pushGroup).getByRole('checkbox', { name: new RegExp(`svc-${i}`) }));
    }
    const sixthPush = within(pushGroup).getByRole('checkbox', { name: /svc-6/ }) as HTMLInputElement;
    expect(sixthPush.disabled).toBe(true);
    expect(screen.getByTestId('topic-push-limit').textContent)
      .toBe('Choose up to 5 services, by name, that get each message.');

    const pullersGroup = screen.getByTestId('topic-pullers');
    for (let i = 1; i <= 5; i++) {
      fireEvent.click(within(pullersGroup).getByRole('checkbox', { name: new RegExp(`svc-${i}`) }));
    }
    const sixthPuller = within(pullersGroup).getByRole('checkbox', { name: /svc-6/ }) as HTMLInputElement;
    expect(sixthPuller.disabled).toBe(true);
    expect(screen.getByTestId('topic-pullers-limit').textContent)
      .toBe('Choose up to 5 services or jobs, by name, that fetch messages from this topic.');

    // 20 existing topics block creating a 21st
    cleanup();
    const twentyTopics = Array.from({ length: 20 }, (_, i) => managedRow('topic', `topic-${i + 1}`));
    setWorkspace({ managed: twentyTopics, form: { kind: 'topic' } });
    render(
      <ProjectAccessProvider cloudTargetId="target-1" project="P">
        <ResourceFormSheet />
      </ProjectAccessProvider>,
    );
    expect((await screen.findByTestId('topic-env-limit')).textContent)
      .toBe('An environment can have at most 20 topics. Delete a topic first, or use another environment.');
    expect((screen.getByRole('button', { name: 'Create Topic' }) as HTMLButtonElement).disabled).toBe(true);
  });

  test('edits an existing topic with read-only name and posts the updated spec', async () => {
    stubAccess();
    const existing = managedRow('topic', 'orders', {
      publishers: ['shop-web'],
      push: [{ service: 'billing', path: '/in' }],
    });
    const resource = topicWorkspaceRow(existing);
    const { saveResource } = setWorkspace({
      managed: [managedRow('service', 'shop-web'), managedRow('service', 'billing'), managedRow('job', 'nightly'), existing],
      form: { kind: 'topic', resource },
    });
    render(
      <ProjectAccessProvider cloudTargetId="target-1" project="P">
        <ResourceFormSheet />
      </ProjectAccessProvider>,
    );

    const nameInput = await screen.findByLabelText(/^Name/) as HTMLInputElement;
    expect(nameInput.readOnly).toBe(true);
    expect(nameInput.value).toBe('orders');

    await waitFor(() => expect((screen.getByRole('button', { name: 'Save changes' }) as HTMLButtonElement).disabled).toBe(false));
    // Saving without edits reports unchanged
    submitTopicForm();
    expect(await screen.findByText(/Nothing changed/)).toBeTruthy();
    expect(saveResource).not.toHaveBeenCalled();

    // Add a puller and update path to default `/` (omitted on save)
    fireEvent.change(screen.getByLabelText('Path for billing'), { target: { value: '/' } });
    fireEvent.click(within(screen.getByTestId('topic-pullers')).getByRole('checkbox', { name: /nightly/ }));
    submitTopicForm();
    await waitFor(() => expect(saveResource).toHaveBeenCalledTimes(1));
    expect(saveResource).toHaveBeenCalledWith('topic', {
      name: 'orders',
      publishers: ['shop-web'],
      push: [{ service: 'billing' }],
      pullers: ['nightly'],
    });
  });
});

describe('topic in Resources list and New resource menu', () => {
  test('renders a topic row with summary, link to /topics/managed/<id>, and Edit/Delete actions', async () => {
    stubAccess();
    const topicManaged = managedRow('topic', 'orders', {
      publishers: ['shop-web'],
      push: [{ service: 'billing', path: '/events' }],
      pullers: ['nightly'],
    });
    const row = topicWorkspaceRow(topicManaged);
    const { openForm, askRemove } = setWorkspace({
      managed: [topicManaged],
      resources: [row],
    });
    render(
      <ProjectAccessProvider cloudTargetId="target-1" project="P">
        <ResourcesTab />
      </ProjectAccessProvider>,
    );

    const link = screen.getByRole('link', { name: 'orders' });
    expect(link.getAttribute('href')).toBe('/topics/managed/topic-orders');
    const rowEl = link.closest('li')!;
    expect(rowEl.textContent).toContain('Publishers: shop-web');
    expect(rowEl.textContent).toContain('Push: billing');
    expect(rowEl.textContent).toContain('Pull: nightly');

    await act(async () => {
      fireEvent.click(within(rowEl).getByRole('button', { name: 'More actions for orders' }));
    });
    const menu = await screen.findByRole('menu');
    await waitFor(() => expect(within(menu).getByRole('menuitem', { name: 'Edit' }).getAttribute('aria-disabled')).not.toBe('true'));
    await act(async () => {
      fireEvent.click(within(menu).getByRole('menuitem', { name: 'Edit' }));
    });
    expect(openForm).toHaveBeenCalledWith('topic', row);

    await act(async () => {
      fireEvent.click(within(rowEl).getByRole('button', { name: 'More actions for orders' }));
    });
    const menu2 = await screen.findByRole('menu');
    await act(async () => {
      fireEvent.click(within(menu2).getByRole('menuitem', { name: 'Delete topic…' }));
    });
    expect(askRemove).toHaveBeenCalledWith(row);
  });

  test('New resource menu disables Topic with the exact permission sentence when PUBSUB_TOPIC_PERMISSION is missing', async () => {
    stubAccess(allBut(PUBSUB_TOPIC_PERMISSION));
    setWorkspace();
    render(
      <ProjectAccessProvider cloudTargetId="target-1" project="P">
        <NewResourceMenu />
      </ProjectAccessProvider>,
    );
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /New resource/ }));
    });
    const item = await screen.findByRole('menuitem', { name: /Topic/ });
    await waitFor(() => {
      expect(item.getAttribute('aria-disabled')).toBe('true');
      expect(item.textContent).toContain(deniedReason(PUBSUB_TOPIC_PERMISSION, 'P'));
    });
  });
});

describe('TopicDetailView', () => {
  test('renders the topic path, console link, publishers, push targets, pullers, variables, delivery settings, and Settings actions', () => {
    stubAccess();
    const topicManaged = managedRow('topic', 'orders', {
      publishers: ['shop-web'],
      push: [{ service: 'billing', path: '/events' }],
      pullers: ['nightly'],
    });
    const row = topicWorkspaceRow(topicManaged);
    setWorkspace({
      managed: [
        managedRow('service', 'shop-web'),
        managedRow('service', 'billing'),
        managedRow('job', 'nightly'),
        topicManaged,
      ],
      resources: [row],
    });
    render(
      <ProjectAccessProvider cloudTargetId="target-1" project="P">
        <TopicDetailView
          seed={{ origin: 'managed', id: topicManaged.id, managed: topicManaged }}
          project={{ id: 'target-1', projectId: 'p' }}
          environment={{ id: 'env-1', name: 'dev' }}
        />
      </ProjectAccessProvider>,
    );

    expect(screen.getByTestId('topic-identity').textContent).toContain('projects/p/topics/orders');
    const consoleLinks = screen.getAllByRole('link', { name: /Open in GCP Console/ });
    expect(consoleLinks[0]!.getAttribute('href')).toContain('cloudpubsub/topic/detail/orders?project=p');

    expect(screen.getByTestId('topic-publishers-panel').textContent).toContain('shop-web');
    expect(screen.getByTestId('topic-publishers-panel').textContent).toContain('SOLDECK_TOPIC_ORDERS');

    expect(screen.getByTestId('topic-push-panel').textContent).toContain('billing');
    expect(screen.getByTestId('topic-push-panel').textContent).toContain('POST /events');

    expect(screen.getByTestId('topic-pullers-panel').textContent).toContain('nightly');
    expect(screen.getByTestId('topic-pullers-panel').textContent).toContain('SOLDECK_SUBSCRIPTION_ORDERS');

    const delivery = screen.getByTestId('topic-delivery-settings-panel').textContent;
    expect(delivery).toContain('60 seconds');
    expect(delivery).toContain('7 days');
    expect(delivery).toContain('10s to 10m');

    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
    expect(screen.getByRole('button', { name: /Edit configuration/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Delete topic…/ })).toBeTruthy();
  });

  test('shows a waiting notice while the topic has not finished being created yet', () => {
    stubAccess();
    const topicManaged = managedRow('topic', 'orders', {}, { status: 'pending', appliedSpec: null });
    const row = topicWorkspaceRow(topicManaged, { provisioned: false, status: 'pending', statusLabel: 'Not deployed' });
    setWorkspace({ managed: [topicManaged], resources: [row] });
    render(
      <ProjectAccessProvider cloudTargetId="target-1" project="P">
        <TopicDetailView
          seed={{ origin: 'managed', id: topicManaged.id, managed: topicManaged }}
          project={{ id: 'target-1', projectId: 'p' }}
          environment={{ id: 'env-1', name: 'dev' }}
        />
      </ProjectAccessProvider>,
    );

    expect(screen.getByText('Waiting for a change to be applied')).toBeTruthy();
  });
});

describe('ServiceAccessPanel topic variables', () => {
  test('lists SOLDECK_TOPIC_* and SOLDECK_SUBSCRIPTION_* variables set from environment topics', () => {
    render(
      <ServiceAccessPanel
        origin="managed"
        isAdopted={false}
        managedSpec={{ ingress: 'public', allowUnauthenticated: false }}
        appliedSpec={{ ingress: 'public', allowUnauthenticated: false }}
        overview={undefined}
        serviceName="shop-web"
        topicSpecs={[
          { name: 'orders', publishers: ['shop-web'] },
          { name: 'events', pullers: ['shop-web'] },
          { name: 'other', publishers: ['billing'] },
        ]}
      />,
    );

    const block = screen.getByTestId('service-topic-variables');
    expect(block.textContent).toContain('SOLDECK_TOPIC_ORDERS (the topic orders)');
    expect(block.textContent).toContain('SOLDECK_SUBSCRIPTION_EVENTS (its subscription of the topic events)');
    expect(block.textContent).not.toContain('SOLDECK_TOPIC_OTHER');
  });
});
