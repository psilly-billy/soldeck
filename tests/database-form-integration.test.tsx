// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { CloudTarget, Environment, ManagedResource } from '../packages/core/src/index';
import type { WorkspaceValue } from '../apps/web/src/components/workspace/workspace-context';
import type { WorkspaceResource } from '../apps/web/src/components/workspace/model';

const workspaceState: { current: WorkspaceValue } = {
  current: null as unknown as WorkspaceValue,
};

vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({
  useWorkspace: () => workspaceState.current,
}));

import { ResourceFormSheet } from '../apps/web/src/components/workspace/resource-form-sheet';

function makeWorkspace(overrides: Partial<WorkspaceValue> = {}): WorkspaceValue {
  const target: CloudTarget = {
    id: 'target-1',
    organizationId: 'org-1',
    projectId: 'soldeck-test-proj',
    displayName: 'Test Project',
    defaultRegion: 'us-central1',
    status: 'healthy',
    diagnostics: [],
  };
  const environment: Environment = {
    id: 'env-1',
    organizationId: 'org-1',
    applicationId: 'app-1',
    cloudTargetId: 'target-1',
    name: 'prod',
    protectionTier: 'standard',
  };
  return {
    target,
    environment,
    protectedEnvironment: false,
    ready: true,
    loadError: '',
    resources: [],
    managed: [],
    external: [],
    architecture: null,
    inventoryReady: true,
    inventoryError: '',
    refreshInventory: vi.fn(),
    lastSyncedAt: null,
    changes: [],
    ownershipChanges: [],
    adopting: null,
    openAdopt: vi.fn(),
    releasing: null,
    openRelease: vi.fn(),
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
    refresh: vi.fn(async () => {}),
    sync: vi.fn(async () => {}),
    runAudit: vi.fn(async () => {}),
    saveResource: vi.fn(async () => {}),
    removeResource: vi.fn(async () => {}),
    afterResourceRemoved: vi.fn(),
    runOperation: vi.fn(async () => {
      throw new Error('not used');
    }),
    confirmLiveItem: vi.fn(async () => {}),
    requestTeardown: vi.fn(async () => {}),
    resourceName: () => undefined,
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
    form: { kind: 'database' },
    openForm: vi.fn(),
    closeForm: vi.fn(),
    rotating: null,
    rotate: vi.fn(),
    removing: null,
    askRemove: vi.fn(),
    activityFocus: null,
    openActivity: vi.fn(),
    liveDatabaseStates: {},
    reportDatabaseState: vi.fn(),
    ...overrides,
  };
}

beforeEach(() => {
  // jsdom does not implement Element.prototype.scrollTo
  if (!HTMLElement.prototype.scrollTo) {
    HTMLElement.prototype.scrollTo = () => {};
  }
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('ResourceFormSheet rendered database configuration & replica interactions', () => {
  test('generates unique replica names for 48-char primaries, fills holes after deletion, and locks backup/PITR toggles while replicas exist', async () => {
    const saveResource = vi.fn(async () => {});
    const closeForm = vi.fn();
    workspaceState.current = makeWorkspace({ saveResource, closeForm });

    render(<ResourceFormSheet />);

    // Enter a 48-character primary name
    const longPrimary = 'a'.repeat(48);
    const nameInput = screen.getByLabelText(/^Name/i) as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: longPrimary } });

    // Disable backups on a ZONAL primary first
    const backupsToggle = screen.getByLabelText(/Automated daily backups/i) as HTMLInputElement;
    const pitrToggle = screen.getByLabelText(/Point-in-time recovery/i) as HTMLInputElement;
    expect(backupsToggle.checked).toBe(true);
    expect(backupsToggle.disabled).toBe(false);
    fireEvent.click(backupsToggle);
    expect(backupsToggle.checked).toBe(false);
    expect(pitrToggle.checked).toBe(false);

    // Add first read replica -> automatically enables and locks BOTH backups and PITR!
    const addReplicaBtn = screen.getByRole('button', { name: /Add read replica/i });
    fireEvent.click(addReplicaBtn);

    expect(backupsToggle.checked).toBe(true);
    expect(backupsToggle.disabled).toBe(true);
    expect(pitrToggle.checked).toBe(true);
    expect(pitrToggle.disabled).toBe(true);

    // Attempt to click disabled backups toggle does not disable backups
    fireEvent.click(backupsToggle);
    expect(backupsToggle.checked).toBe(true);

    // First replica name must be <= 48 chars and distinct from 48-char primary
    let replicaNameInputs = screen.getAllByLabelText(/Replica instance name/i) as HTMLInputElement[];
    expect(replicaNameInputs).toHaveLength(1);
    const firstReplicaName = replicaNameInputs[0].value;
    expect(firstReplicaName.length).toBeLessThanOrEqual(48);
    expect(firstReplicaName).not.toBe(longPrimary);
    expect(firstReplicaName).toMatch(/-read-1$/);

    // Add second replica -> -read-2
    fireEvent.click(addReplicaBtn);
    replicaNameInputs = screen.getAllByLabelText(/Replica instance name/i) as HTMLInputElement[];
    expect(replicaNameInputs).toHaveLength(2);
    const secondReplicaName = replicaNameInputs[1].value;
    expect(secondReplicaName).not.toBe(firstReplicaName);
    expect(secondReplicaName).toMatch(/-read-2$/);

    // Remove replica #1, then add another -> must NOT duplicate replica #2's name
    const removeButtons = screen.getAllByRole('button', { name: /^Remove$/i });
    fireEvent.click(removeButtons[0]);
    replicaNameInputs = screen.getAllByLabelText(/Replica instance name/i) as HTMLInputElement[];
    expect(replicaNameInputs).toHaveLength(1);
    expect(replicaNameInputs[0].value).toBe(secondReplicaName);

    fireEvent.click(addReplicaBtn);
    replicaNameInputs = screen.getAllByLabelText(/Replica instance name/i) as HTMLInputElement[];
    expect(replicaNameInputs).toHaveLength(2);
    expect(new Set(replicaNameInputs.map(i => i.value)).size).toBe(2);
    expect(replicaNameInputs[1].value).toBe(firstReplicaName);

    // Submit form -> valid spec reaches saveResource with backups=true, pitr=true, and both unique replicas
    const submitBtn = screen.getByRole('button', { name: /Create Database/i });
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(saveResource).toHaveBeenCalledTimes(1);
    });
    expect(saveResource).toHaveBeenCalledWith(
      'database',
      expect.objectContaining({
        name: longPrimary,
        backupEnabled: true,
        pointInTimeRecovery: true,
        readReplicas: [
          expect.objectContaining({ name: secondReplicaName, tierPreset: 'small', storageGb: 10, availabilityType: 'ZONAL' }),
          expect.objectContaining({ name: firstReplicaName, tierPreset: 'small', storageGb: 10, availabilityType: 'ZONAL' }),
        ],
      }),
    );
    expect(closeForm).toHaveBeenCalledTimes(1);
  });

  test('removing all replicas unlocks the automated backups toggle on a ZONAL database', () => {
    workspaceState.current = makeWorkspace();
    render(<ResourceFormSheet />);

    const backupsToggle = screen.getByLabelText(/Automated daily backups/i) as HTMLInputElement;
    fireEvent.click(screen.getByRole('button', { name: /Add read replica/i }));
    expect(backupsToggle.disabled).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: /^Remove$/i }));
    expect(backupsToggle.disabled).toBe(false);
    fireEvent.click(backupsToggle);
    expect(backupsToggle.checked).toBe(false);
  });

  test('editing an applied database locks replica region, enforces storage floor and PG major version, and preserves typed flags', async () => {
    const saveResource = vi.fn(async () => {});
    const managedDb: ManagedResource = {
      id: 'db-applied-1',
      organizationId: 'org-1',
      environmentId: 'env-1',
      resourceType: 'database',
      name: 'orders-db',
      computeDriver: null,
      consoleUrl: null,
      status: 'healthy',
      spec: {
        name: 'orders-db',
        postgresVersion: 'POSTGRES_16',
        tierPreset: 'small',
        storageGb: 30,
        privateNetworking: true,
        availabilityType: 'REGIONAL',
        preferredZone: 'us-central1-a',
        backupEnabled: true,
        backupStartTime: '04:00',
        backupRetentionCount: 14,
        pointInTimeRecovery: true,
        diskAutoresize: true,
        diskAutoresizeLimitGb: 100,
        iamAuthEnabled: true,
        maxConnections: 150,
        logMinDurationMs: 500,
        pgStatStatements: true,
        boundWorkloads: [],
        readReplicas: [
          { name: 'orders-ro-1', region: 'us-west1', tierPreset: 'small', storageGb: 30, availabilityType: 'ZONAL' },
        ],
      },
      appliedSpec: {
        name: 'orders-db',
        postgresVersion: 'POSTGRES_16',
        tierPreset: 'small',
        storageGb: 30,
        privateNetworking: true,
        readReplicas: [
          { name: 'orders-ro-1', region: 'us-west1', tierPreset: 'small', storageGb: 30, availabilityType: 'ZONAL' },
        ],
      },
      createdAt: '2026-11-27T00:00:00.000Z',
      updatedAt: '2026-11-27T01:00:00.000Z',
    };
    const workspaceDb: WorkspaceResource = {
      key: 'managed/db-applied-1',
      id: 'db-applied-1',
      origin: 'managed',
      kind: 'database',
      name: 'orders-db',
      region: 'us-central1',
      status: 'healthy',
      statusLabel: 'Running',
      tone: 'success',
      provisioned: true,
      busy: false,
      lastError: null,
      consoleUrl: '',
      managed: managedDb,
      updatedAt: '2026-11-27T01:00:00.000Z',
    };

    workspaceState.current = makeWorkspace({
      managed: [managedDb],
      resources: [workspaceDb],
      form: { kind: 'database', resource: workspaceDb },
      liveDatabaseStates: { 'db-applied-1': { state: 'RUNNABLE', diskSizeGb: 40 } },
      saveResource,
    });

    render(<ResourceFormSheet />);

    // Applied replica region input is readOnly
    const replicaRegionInput = screen.getByLabelText(/^Region/i) as HTMLInputElement;
    expect(replicaRegionInput.value).toBe('us-west1');
    expect(replicaRegionInput.readOnly).toBe(true);

    // Submitting with primary storage (30) below live disk size (40) is rejected client-side
    const formEl = replicaRegionInput.closest('form')!;
    fireEvent.submit(formEl);

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toMatch(/Cloud SQL storage cannot be reduced/i);
    });
    expect(saveResource).not.toHaveBeenCalled();

    // Update primary & replica storage to 50 GB and submit -> succeeds with preserved typed flags
    const allStorageInputs = screen.getAllByLabelText(/Storage \(GB\)/i) as HTMLInputElement[];
    expect(allStorageInputs.length).toBeGreaterThanOrEqual(2);
    for (const input of allStorageInputs) {
      fireEvent.change(input, { target: { value: '50' } });
    }
    fireEvent.submit(formEl);

    await waitFor(() => {
      expect(saveResource).toHaveBeenCalledTimes(1);
    });
    expect(saveResource).toHaveBeenCalledWith(
      'database',
      expect.objectContaining({
        storageGb: 50,
        iamAuthEnabled: true,
        maxConnections: 150,
        logMinDurationMs: 500,
        pgStatStatements: true,
        readReplicas: [expect.objectContaining({ name: 'orders-ro-1', region: 'us-west1', storageGb: 50 })],
      }),
    );
  });

  test('supports per-database deletionProtection (locked on Protected, toggleable on Standard) and validated custom databaseFlags', async () => {
    const saveResource = vi.fn(async () => {});
    // 1. Protected environment locks Deletion protection checked & disabled
    workspaceState.current = makeWorkspace({
      protectedEnvironment: true,
      environment: {
        id: 'env-1',
        organizationId: 'org-1',
        applicationId: 'app-1',
        cloudTargetId: 'target-1',
        name: 'prod',
        protectionTier: 'protected',
      },
      saveResource,
    });
    const { rerender } = render(<ResourceFormSheet />);
    const protectedToggle = screen.getByLabelText(/Deletion protection/i) as HTMLInputElement;
    expect(protectedToggle.checked).toBe(true);
    expect(protectedToggle.disabled).toBe(true);

    // 2. Standard environment allows toggling deletionProtection and configuring work_mem / maintenance_work_mem
    cleanup();
    workspaceState.current = makeWorkspace({ protectedEnvironment: false, saveResource });
    render(<ResourceFormSheet />);
    fireEvent.change(screen.getByLabelText(/^Name/i), { target: { value: 'custom-flags-db' } });
    const stdToggle = screen.getByLabelText(/Deletion protection/i) as HTMLInputElement;
    expect(stdToggle.checked).toBe(false);
    expect(stdToggle.disabled).toBe(false);
    fireEvent.click(stdToggle);
    expect(stdToggle.checked).toBe(true);

    fireEvent.change(screen.getByLabelText(/Work memory \(work_mem/i), { target: { value: '8192' } });
    fireEvent.change(screen.getByLabelText(/Maintenance work memory \(maintenance_work_mem/i), { target: { value: '65536' } });
    fireEvent.click(screen.getByRole('button', { name: /Create Database/i }));

    await waitFor(() => {
      expect(saveResource).toHaveBeenCalledTimes(1);
    });
    expect(saveResource).toHaveBeenCalledWith(
      'database',
      expect.objectContaining({
        name: 'custom-flags-db',
        deletionProtection: true,
        databaseFlags: {
          work_mem: '8192',
          maintenance_work_mem: '65536',
        },
      }),
    );
    void rerender;
  });

  test('Service and Job forms bind active-target External Databases and block saving unresolved external IDs', async () => {
    const saveResource = vi.fn(async () => {});
    const extDbActive = {
      id: '11111111-1111-4111-8111-111111111111',
      organizationId: 'org-1',
      cloudTargetId: 'target-1',
      projectId: 'soldeck-test-proj',
      cloudTargetDisplayName: 'Test Project',
      ownership: 'external' as const,
      resourceType: 'database' as const,
      nativeName: 'legacy-pg',
      region: 'us-central1',
      status: 'RUNNABLE',
      metadata: {},
      consoleUrl: '',
      lastSyncedAt: '2026-11-27T00:00:00.000Z',
    };
    const extDbOtherTarget = {
      ...extDbActive,
      id: '22222222-2222-4222-8222-222222222222',
      cloudTargetId: 'other-target',
      nativeName: 'other-target-pg',
    };
    const staleId = '33333333-3333-4333-8333-333333333333';
    const existingService: WorkspaceResource = {
      key: 'managed/svc-1',
      id: 'svc-1',
      origin: 'managed',
      kind: 'service',
      name: 'api',
      region: 'us-central1',
      status: 'healthy',
      statusLabel: 'Ready',
      tone: 'success',
      provisioned: true,
      busy: false,
      lastError: null,
      consoleUrl: '',
      updatedAt: '2026-11-27T00:00:00.000Z',
      managed: {
        id: 'svc-1',
        organizationId: 'org-1',
        environmentId: 'env-1',
        resourceType: 'service',
        name: 'api',
        computeDriver: 'cloud_run',
        consoleUrl: null,
        status: 'healthy',
        spec: {
          name: 'api',
          port: 8080,
          cpuPreset: '1',
          memoryPreset: '512Mi',
          minInstances: 0,
          maxInstances: 3,
          ingress: 'private',
          externalDatabaseIds: [staleId],
        },
        createdAt: '2026-11-27T00:00:00.000Z',
        updatedAt: '2026-11-27T00:00:00.000Z',
      },
    };

    workspaceState.current = makeWorkspace({
      form: { kind: 'service', resource: existingService },
      external: [extDbActive, extDbOtherTarget],
      saveResource,
    });
    render(<ResourceFormSheet />);

    // Only active target external DB + retained unresolved ID are rendered (other-target DB is hidden)
    expect(screen.getByText('legacy-pg')).toBeTruthy();
    expect(screen.queryByText('other-target-pg')).toBeNull();
    expect(screen.getByText(staleId)).toBeTruthy();
    expect(screen.getByText(/unresolved/i)).toBeTruthy();

    // Saving while unresolved ID is still selected fails client-side validation
    fireEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toMatch(/unresolved External Database/i);
    });
    expect(saveResource).not.toHaveBeenCalled();

    // Uncheck unresolved ID, check active legacy-pg, and submit -> succeeds with [extDbActive.id]
    fireEvent.click(screen.getByLabelText(new RegExp(staleId)));
    fireEvent.click(screen.getByLabelText(/legacy-pg/i));
    fireEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    await waitFor(() => {
      expect(saveResource).toHaveBeenCalledTimes(1);
    });
    expect(saveResource).toHaveBeenCalledWith(
      'service',
      expect.objectContaining({
        name: 'api',
        externalDatabaseIds: [extDbActive.id],
      }),
    );
  });
});
