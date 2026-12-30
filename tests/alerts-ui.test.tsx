// @vitest-environment jsdom
/**
 * Alerts and uptime checks in the UI: New resource menu, create/edit form (conditions per target
 * kind, threshold and path visibility, permission gate, spec builder and validation), Resources
 * list summary, watched service panel, resource map exclusion, and delete dialog notice.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { ManagedResource } from '../packages/core/src/managed-resources';
import {
  ALERT_CONDITIONS,
  ALERT_PERMISSION,
  UPTIME_INTERNAL_SERVICE,
  alertConditionsFor,
  alertSummary,
  type AlertSpec,
} from '../packages/core/src/alerts';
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

import { ResourceFormSheet } from '../apps/web/src/components/workspace/resource-form-sheet';
import { ProjectAccessProvider, resetProjectAccessCache } from '../apps/web/src/components/project-access';
import { ResourcesTab } from '../apps/web/src/components/workspace/resources-tab';
import { NewResourceMenu } from '../apps/web/src/components/workspace/new-resource-menu';
import { RemoveResourceDialog } from '../apps/web/src/components/workspace/remove-resource-dialog';
import { buildResourceMap } from '../apps/web/src/components/workspace/resource-map-model';
import { WatchedResourceAlertsPanel } from '../apps/web/src/components/alerts/watched-resource-alerts';
import {
  buildAlertSpec,
  encodeAlertTarget,
  initialAlertValues,
  parseAlertFormValues,
} from '../apps/web/src/components/alerts/alert-form-model';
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
    consoleUrl: null,
    status: 'healthy',
    spec: { name, ...spec },
    appliedSpec: { name, ...spec },
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...extra,
  } as ManagedResource;
}

function workspaceRow(managed: ManagedResource, extra: Partial<WorkspaceResource> = {}): WorkspaceResource {
  return {
    key: `managed:${managed.id}`,
    id: managed.id,
    origin: 'managed',
    kind: managed.resourceType as WorkspaceResource['kind'],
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

function submitAlertForm() {
  fireEvent.submit(screen.getByRole('button', { name: /Create Alert|Save changes/ }).closest('form')!);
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

describe('alert form model', () => {
  test('builds the spec: omits default threshold and / path, trims, lowercases, deduplicates and sorts emails', () => {
    const errorRateDefault = ALERT_CONDITIONS.error_rate.threshold!.defaultValue;

    expect(buildAlertSpec({
      name: 'api-errors',
      targetKey: encodeAlertTarget('service', 'shop-api'),
      condition: 'error_rate',
      threshold: String(errorRateDefault),
      path: '/ignored',
      emails: '  Ops@Example.COM \n dev@example.com, ops@example.com \n',
    })).toEqual({
      name: 'api-errors',
      target: { type: 'service', name: 'shop-api' },
      condition: 'error_rate',
      emails: ['dev@example.com', 'ops@example.com'],
    });

    const nonDefault = errorRateDefault === 10 ? 15 : 10;
    expect(buildAlertSpec({
      name: 'api-errors',
      targetKey: encodeAlertTarget('service', 'shop-api'),
      condition: 'error_rate',
      threshold: String(nonDefault),
      path: '',
      emails: 'ops@example.com',
    })).toEqual({
      name: 'api-errors',
      target: { type: 'service', name: 'shop-api' },
      condition: 'error_rate',
      threshold: nonDefault,
      emails: ['ops@example.com'],
    });

    // Uptime omits default `/` and keeps a custom path.
    expect(buildAlertSpec({
      name: 'api-up',
      targetKey: encodeAlertTarget('service', 'shop-api'),
      condition: 'uptime',
      threshold: '',
      path: '/',
      emails: 'ops@example.com',
    })).toEqual({
      name: 'api-up',
      target: { type: 'service', name: 'shop-api' },
      condition: 'uptime',
      emails: ['ops@example.com'],
    });

    expect(buildAlertSpec({
      name: 'api-up',
      targetKey: encodeAlertTarget('service', 'shop-api'),
      condition: 'uptime',
      threshold: '',
      path: ' /health ',
      emails: 'ops@example.com',
    })).toEqual({
      name: 'api-up',
      target: { type: 'service', name: 'shop-api' },
      condition: 'uptime',
      path: '/health',
      emails: ['ops@example.com'],
    });
  });

  test('validation refuses zero emails, six emails, and a malformed address', () => {
    const base = {
      name: 'api-errors',
      targetKey: encodeAlertTarget('service', 'shop-api'),
      condition: 'error_rate' as const,
      threshold: '',
      path: '',
    };

    const zero = parseAlertFormValues({ ...base, emails: '   \n  ' });
    expect('problem' in zero).toBe(true);

    const six = parseAlertFormValues({
      ...base,
      emails: ['a@example.com', 'b@example.com', 'c@example.com', 'd@example.com', 'e@example.com', 'f@example.com'].join('\n'),
    });
    expect('problem' in six).toBe(true);

    const malformed = parseAlertFormValues({ ...base, emails: 'not-an-email' });
    expect('problem' in malformed).toBe(true);

    const valid = parseAlertFormValues({ ...base, emails: 'Ops@Example.COM\nadmin@example.com' });
    expect('spec' in valid).toBe(true);
    if ('spec' in valid) {
      expect(valid.spec.emails).toEqual(['admin@example.com', 'ops@example.com']);
    }
  });

  test('loads a saved alert into edit values', () => {
    const savedSpec: AlertSpec = {
      name: 'db-cpu',
      target: { type: 'database', name: 'orders-db' },
      condition: 'cpu',
      threshold: 90,
      emails: ['dba@example.com', 'ops@example.com'],
    };
    const row = workspaceRow(managedRow('alert' as ManagedResource['resourceType'], 'db-cpu', savedSpec as unknown as Record<string, unknown>));
    const loaded = initialAlertValues(row);
    expect(loaded).toEqual({
      name: 'db-cpu',
      targetKey: 'database:orders-db',
      condition: 'cpu',
      threshold: ALERT_CONDITIONS.cpu.threshold?.defaultValue === 90 ? '' : '90',
      path: '',
      emails: 'dba@example.com\nops@example.com',
    });
  });
});

describe('New resource menu', () => {
  test('offers Alert and opens the alert form when clicked', async () => {
    stubAccess();
    const { openForm } = setWorkspace();
    render(
      <ProjectAccessProvider cloudTargetId="target-1" project="P">
        <NewResourceMenu />
      </ProjectAccessProvider>,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /New resource/ }));
    });
    const item = await screen.findByRole('menuitem', { name: /Alert/ });
    await waitFor(() => expect(item.getAttribute('aria-disabled')).not.toBe('true'));
    await act(async () => {
      fireEvent.click(item);
    });
    expect(openForm).toHaveBeenCalledWith('alert');
  });

  test('disables Alert with the exact permission sentence when ALERT_PERMISSION is missing', async () => {
    stubAccess(allBut(ALERT_PERMISSION));
    setWorkspace();
    render(
      <ProjectAccessProvider cloudTargetId="target-1" project="P">
        <NewResourceMenu />
      </ProjectAccessProvider>,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /New resource/ }));
    });
    const item = await screen.findByRole('menuitem', { name: /Alert/ });
    await waitFor(() => {
      expect(item.getAttribute('aria-disabled')).toBe('true');
      expect(item.textContent).toContain(deniedReason(ALERT_PERMISSION, 'P'));
    });
  });
});

describe('Alert create and edit form', () => {
  test('shows the right conditions per target kind and threshold/path fields only when they apply', async () => {
    stubAccess();
    setWorkspace({
      managed: [
        managedRow('service', 'shop-api', { ingress: 'public', allowUnauthenticated: true }),
        managedRow('job', 'nightly-sync'),
        managedRow('database', 'orders-db'),
      ],
      form: { kind: 'alert' },
    });
    render(
      <ProjectAccessProvider cloudTargetId="target-1" project="P">
        <ResourceFormSheet />
      </ProjectAccessProvider>,
    );

    const targetSelect = await screen.findByLabelText(/^What to watch/) as HTMLSelectElement;
    await waitFor(() => expect(targetSelect.disabled).toBe(false));
    const conditionSelect = screen.getByLabelText(/^Condition/) as HTMLSelectElement;

    // Service: uptime, error_rate, latency
    fireEvent.change(targetSelect, { target: { value: 'service:shop-api' } });
    const serviceOptionValues = Array.from(conditionSelect.options).map(option => option.value);
    expect(serviceOptionValues).toEqual(alertConditionsFor('service'));

    // Select uptime: shows Path, hides Threshold
    fireEvent.change(conditionSelect, { target: { value: 'uptime' } });
    expect(screen.getByLabelText(/^Path/)).toBeTruthy();
    expect(screen.queryByLabelText(/^Threshold/)).toBeNull();
    expect(screen.getByTestId('alert-condition-description').textContent).toBe(ALERT_CONDITIONS.uptime.description);

    // Select error_rate: shows Threshold, hides Path
    fireEvent.change(conditionSelect, { target: { value: 'error_rate' } });
    expect(screen.getByLabelText(/^Threshold/)).toBeTruthy();
    expect(screen.queryByLabelText(/^Path/)).toBeNull();
    expect(screen.getByTestId('alert-condition-description').textContent).toBe(ALERT_CONDITIONS.error_rate.description);

    // Job: failed_run only, hides both Threshold and Path
    fireEvent.change(targetSelect, { target: { value: 'job:nightly-sync' } });
    const jobOptionValues = Array.from(conditionSelect.options).map(option => option.value);
    expect(jobOptionValues).toEqual(alertConditionsFor('job'));
    expect(screen.queryByLabelText(/^Threshold/)).toBeNull();
    expect(screen.queryByLabelText(/^Path/)).toBeNull();

    // Database: cpu, memory, disk, shows Threshold and hides Path
    fireEvent.change(targetSelect, { target: { value: 'database:orders-db' } });
    const dbOptionValues = Array.from(conditionSelect.options).map(option => option.value);
    expect(dbOptionValues).toEqual(alertConditionsFor('database'));
    expect(screen.getByLabelText(/^Threshold/)).toBeTruthy();
    expect(screen.queryByLabelText(/^Path/)).toBeNull();
  });

  test('disables uptime check with its reason for an Internal service and selects an allowed condition', async () => {
    stubAccess();
    setWorkspace({
      managed: [managedRow('service', 'internal-api', { ingress: 'private' })],
      form: { kind: 'alert' },
    });
    render(
      <ProjectAccessProvider cloudTargetId="target-1" project="P">
        <ResourceFormSheet />
      </ProjectAccessProvider>,
    );

    const targetSelect = await screen.findByLabelText(/^What to watch/) as HTMLSelectElement;
    await waitFor(() => expect(targetSelect.disabled).toBe(false));
    fireEvent.change(targetSelect, { target: { value: 'service:internal-api' } });

    const conditionSelect = screen.getByLabelText(/^Condition/) as HTMLSelectElement;
    const uptimeOption = Array.from(conditionSelect.options).find(option => option.value === 'uptime')!;
    expect(uptimeOption.disabled).toBe(true);
    expect(conditionSelect.value).toBe('error_rate');
    expect(screen.getByTestId('uptime-disabled-reason').textContent).toBe(UPTIME_INTERNAL_SERVICE);
  });

  test('disables the form with the exact permission sentence when ALERT_PERMISSION is missing', async () => {
    stubAccess(allBut(ALERT_PERMISSION));
    setWorkspace({
      managed: [managedRow('service', 'shop-api')],
      form: { kind: 'alert' },
    });
    render(
      <ProjectAccessProvider cloudTargetId="target-1" project="P">
        <ResourceFormSheet />
      </ProjectAccessProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('alert-denied').textContent).toBe(deniedReason(ALERT_PERMISSION, 'P'));
    });
    expect((screen.getByLabelText(/^Name/) as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Create Alert' }) as HTMLButtonElement).disabled).toBe(true);
  });

  test('edit mode loads a saved alert, keeps name and target fixed, and submits updates', async () => {
    stubAccess();
    const existingSpec: AlertSpec = {
      name: 'api-errors',
      target: { type: 'service', name: 'shop-api' },
      condition: 'error_rate',
      threshold: 12,
      emails: ['ops@example.com'],
    };
    const existing = managedRow('alert' as ManagedResource['resourceType'], 'api-errors', existingSpec as unknown as Record<string, unknown>);
    const resource = workspaceRow(existing);
    const { saveResource, closeForm } = setWorkspace({
      managed: [managedRow('service', 'shop-api', { ingress: 'public', allowUnauthenticated: true }), existing],
      form: { kind: 'alert', resource },
    });
    render(
      <ProjectAccessProvider cloudTargetId="target-1" project="P">
        <ResourceFormSheet />
      </ProjectAccessProvider>,
    );

    const nameInput = await screen.findByLabelText(/^Name/) as HTMLInputElement;
    expect(nameInput.readOnly).toBe(true);
    expect(nameInput.value).toBe('api-errors');

    const targetSelect = screen.getByLabelText(/^What to watch/) as HTMLSelectElement;
    expect(targetSelect.disabled).toBe(true);
    expect(targetSelect.value).toBe('service:shop-api');

    const emailsInput = screen.getByLabelText(/^Email addresses/) as HTMLTextAreaElement;
    expect(emailsInput.value).toBe('ops@example.com');

    await waitFor(() => expect((screen.getByRole('button', { name: 'Save changes' }) as HTMLButtonElement).disabled).toBe(false));

    // Saving without changes is refused.
    submitAlertForm();
    expect(await screen.findByText(/Nothing changed/)).toBeTruthy();
    expect(saveResource).not.toHaveBeenCalled();

    // Update threshold back to blank (default omitted) and add a second email.
    fireEvent.change(screen.getByLabelText(/^Threshold/), { target: { value: '' } });
    fireEvent.change(emailsInput, { target: { value: 'ops@example.com\nAdmin@Example.com' } });
    submitAlertForm();

    await waitFor(() => expect(saveResource).toHaveBeenCalledTimes(1));
    expect(saveResource).toHaveBeenCalledWith('alert', {
      name: 'api-errors',
      target: { type: 'service', name: 'shop-api' },
      condition: 'error_rate',
      emails: ['admin@example.com', 'ops@example.com'],
    });
    expect(closeForm).toHaveBeenCalledTimes(1);
  });
});

describe('Alerts in Resources list, watched service, delete dialog and resource map', () => {
  test('Resources list shows the Alerts section with alertSummary and Edit/Delete actions', async () => {
    stubAccess();
    const spec: AlertSpec = {
      name: 'api-errors',
      target: { type: 'service', name: 'shop-api' },
      condition: 'error_rate',
      emails: ['a@example.com', 'b@example.com'],
    };
    const svcManaged = managedRow('service', 'shop-api');
    const alertManaged = managedRow('alert' as ManagedResource['resourceType'], 'api-errors', spec as unknown as Record<string, unknown>);
    const svcRow = workspaceRow(svcManaged);
    const alertRow = workspaceRow(alertManaged);
    const { openForm, askRemove } = setWorkspace({
      managed: [svcManaged, alertManaged],
      resources: [svcRow, alertRow],
    });
    render(
      <ProjectAccessProvider cloudTargetId="target-1" project="P">
        <ResourcesTab />
      </ProjectAccessProvider>,
    );

    const alertsSection = screen.getByRole('region', { name: 'Alerts' });
    expect(alertsSection.textContent).toContain('api-errors');
    expect(alertsSection.textContent).toContain(alertSummary(spec));

    // Watched service row also notes its watching alert.
    const servicesSection = screen.getByRole('region', { name: 'Services' });
    expect(servicesSection.textContent).toContain('1 alert: api-errors');

    await act(async () => {
      fireEvent.click(within(alertsSection).getByRole('button', { name: 'More actions for api-errors' }));
    });
    const menu = await screen.findByRole('menu');
    await waitFor(() => expect(within(menu).getByRole('menuitem', { name: 'Edit' }).getAttribute('aria-disabled')).not.toBe('true'));
    await act(async () => {
      fireEvent.click(within(menu).getByRole('menuitem', { name: 'Edit' }));
    });
    expect(openForm).toHaveBeenCalledWith('alert', alertRow);

    await act(async () => {
      fireEvent.click(within(alertsSection).getByRole('button', { name: 'More actions for api-errors' }));
    });
    const menu2 = await screen.findByRole('menu');
    await act(async () => {
      fireEvent.click(within(menu2).getByRole('menuitem', { name: 'Delete alert…' }));
    });
    expect(askRemove).toHaveBeenCalledWith(alertRow);
  });

  test('WatchedResourceAlertsPanel shows a watched service alerts and opens pre-filled Add alert', async () => {
    stubAccess();
    const spec: AlertSpec = {
      name: 'api-errors',
      target: { type: 'service', name: 'shop-api' },
      condition: 'error_rate',
      emails: ['ops@example.com'],
    };
    const otherSpec: AlertSpec = {
      name: 'job-fails',
      target: { type: 'job', name: 'nightly' },
      condition: 'failed_run',
      emails: ['ops@example.com'],
    };
    const onAddAlert = vi.fn();
    const onEditAlert = vi.fn();
    render(
      <ProjectAccessProvider cloudTargetId="target-1" project="P">
        <WatchedResourceAlertsPanel
          targetType="service"
          targetName="shop-api"
          managed={[
            managedRow('alert' as ManagedResource['resourceType'], 'api-errors', spec as unknown as Record<string, unknown>),
            managedRow('alert' as ManagedResource['resourceType'], 'job-fails', otherSpec as unknown as Record<string, unknown>),
          ]}
          onAddAlert={onAddAlert}
          onEditAlert={onEditAlert}
        />
      </ProjectAccessProvider>,
    );

    const panel = screen.getByTestId('watched-resource-alerts');
    expect(panel.textContent).toContain('api-errors');
    expect(panel.textContent).toContain(alertSummary(spec));
    expect(panel.textContent).not.toContain('job-fails');

    await waitFor(() => {
      const button = within(panel).getByRole('button', { name: /Add alert/ });
      expect(button.getAttribute('aria-disabled')).not.toBe('true');
    });
    fireEvent.click(within(panel).getByRole('button', { name: /Add alert/ }));
    expect(onAddAlert).toHaveBeenCalledTimes(1);

    fireEvent.click(within(panel).getByRole('button', { name: 'Edit alert api-errors' }));
    expect(onEditAlert).toHaveBeenCalledWith('api-errors');

    // Empty state shows "No alerts" with Add alert button.
    cleanup();
    render(
      <ProjectAccessProvider cloudTargetId="target-1" project="P">
        <WatchedResourceAlertsPanel
          targetType="service"
          targetName="shop-api"
          managed={[]}
          onAddAlert={onAddAlert}
        />
      </ProjectAccessProvider>,
    );
    expect(screen.getByTestId('watched-resource-alerts').textContent).toContain('No alerts');
  });

  test('deleting a watched service mentions the alerts that will be removed with it', () => {
    stubAccess();
    const svcManaged = managedRow('service', 'shop-api');
    const alertSpec: AlertSpec = {
      name: 'api-errors',
      target: { type: 'service', name: 'shop-api' },
      condition: 'error_rate',
      emails: ['ops@example.com'],
    };
    const alertManaged = managedRow('alert' as ManagedResource['resourceType'], 'api-errors', alertSpec as unknown as Record<string, unknown>);
    setWorkspace({
      managed: [svcManaged, alertManaged],
      removing: workspaceRow(svcManaged),
    });
    render(
      <ProjectAccessProvider cloudTargetId="target-1" project="P">
        <RemoveResourceDialog />
      </ProjectAccessProvider>,
    );

    expect(screen.getByTestId('remove-watched-alerts').textContent).toContain('api-errors');
  });

  test('resource map does not draw alerts as nodes', () => {
    const svc = managedRow('service', 'shop-api');
    const alertSpec: AlertSpec = {
      name: 'api-errors',
      target: { type: 'service', name: 'shop-api' },
      condition: 'error_rate',
      emails: ['ops@example.com'],
    };
    const alert = managedRow('alert' as ManagedResource['resourceType'], 'api-errors', alertSpec as unknown as Record<string, unknown>);
    const map = buildResourceMap({
      managed: [svc, alert],
      external: [],
      changes: [],
      environmentId: 'env-1',
      targetId: 'target-1',
      projectId: 'p',
      region: 'us-central1',
    });
    expect(map.nodes.map(node => `${node.kind}:${node.name}`)).toEqual(['service:shop-api']);
  });
});
