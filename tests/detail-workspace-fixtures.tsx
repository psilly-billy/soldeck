/**
 * Shared fixtures for the Database and Secret detail page tests: a hand-built workspace value
 * (the tests mock `useWorkspace`) and resources.
 */
import { vi } from 'vitest';
import type { CloudTarget, Environment, ManagedResource } from '../packages/core/src/index';
import type { WorkspaceValue } from '../apps/web/src/components/workspace/workspace-context';
import type { LiveItem, WorkspaceResource } from '../apps/web/src/components/workspace/model';

export const PROJECT = { id: '22222222-2222-4222-8222-222222222222', projectId: 'soldeck-test-proj' };
export const ENV_ID = '33333333-3333-4333-8333-333333333333';

export function makeDbResource(id: string, name: string, origin: 'managed' | 'external' = 'managed', overrides: Partial<WorkspaceResource> = {}): WorkspaceResource {
  const managed: ManagedResource | undefined = origin === 'managed'
    ? {
      id,
      organizationId: 'org-1',
      environmentId: ENV_ID,
      resourceType: 'database',
      name,
      computeDriver: null,
      consoleUrl: null,
      status: 'healthy',
      spec: {
        name,
        postgresVersion: 'POSTGRES_16',
        tierPreset: 'small',
        storageGb: 20,
        privateNetworking: true,
        backupEnabled: true,
        pointInTimeRecovery: true,
        boundWorkloads: ['web-api'],
      },
      createdAt: '2026-11-27T00:00:00.000Z',
      updatedAt: '2026-11-27T01:00:00.000Z',
    }
    : undefined;
  return {
    key: `${origin}:${id}`,
    id,
    origin,
    kind: 'database',
    name,
    region: 'us-central1',
    status: 'healthy',
    statusLabel: 'Live',
    tone: 'success',
    provisioned: true,
    busy: false,
    lastError: null,
    consoleUrl: 'https://console.cloud.google.com/sql/instances/' + name,
    managed,
    updatedAt: '2026-11-27T01:00:00.000Z',
    ...overrides,
  };
}

export function makeSecretResource(id: string, name: string, origin: 'managed' | 'external' = 'managed', overrides: Partial<WorkspaceResource> = {}, spec: Record<string, unknown> = {}, appliedTopology: Record<string, unknown> | null = null): WorkspaceResource {
  const managed: ManagedResource | undefined = origin === 'managed'
    ? {
      id,
      organizationId: 'org-1',
      environmentId: ENV_ID,
      resourceType: 'secret',
      name,
      computeDriver: null,
      consoleUrl: null,
      status: 'healthy',
      spec: { name, boundWorkloads: ['web-api'], version: '3', hasValue: true, ...spec },
      appliedTopology: appliedTopology as ManagedResource['appliedTopology'],
      createdAt: '2026-11-27T00:00:00.000Z',
      updatedAt: '2026-11-27T01:00:00.000Z',
    }
    : undefined;
  return {
    key: `${origin}:${id}`,
    id,
    origin,
    kind: 'secret',
    name,
    region: '',
    status: 'healthy',
    statusLabel: 'Live',
    tone: 'success',
    provisioned: true,
    busy: false,
    lastError: null,
    consoleUrl: 'https://console.cloud.google.com/security/secret-manager/secret/' + name,
    managed,
    updatedAt: '2026-11-27T01:00:00.000Z',
    ...overrides,
  };
}

export function makeJobResource(id: string, name: string): WorkspaceResource {
  return {
    key: `managed:${id}`,
    id,
    origin: 'managed',
    kind: 'job',
    name,
    region: 'us-central1',
    status: 'healthy',
    statusLabel: 'Live',
    tone: 'success',
    provisioned: true,
    busy: false,
    lastError: null,
    consoleUrl: null,
    updatedAt: '2026-11-27T01:00:00.000Z',
  };
}

export function makeWorkspace(overrides: Partial<WorkspaceValue> = {}): WorkspaceValue {
  const target: CloudTarget = {
    id: PROJECT.id,
    organizationId: 'org-1',
    projectId: PROJECT.projectId,
    displayName: 'Test Project',
    defaultRegion: 'us-central1',
    status: 'healthy',
    diagnostics: [],
  };
  const environment: Environment = {
    id: ENV_ID,
    organizationId: 'org-1',
    applicationId: 'app-1',
    cloudTargetId: PROJECT.id,
    name: 'prod',
    protectionTier: 'protected',
  };
  return {
    target,
    environment,
    protectedEnvironment: true,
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
    tab: 'overview',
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
    openForm: vi.fn(),
    closeForm: vi.fn(),
    rotating: null,
    rotate: vi.fn(),
    removing: null,
    removeOptions: null,
    askRemove: vi.fn(),
    activityFocus: null,
    openActivity: vi.fn(),
    liveDatabaseStates: {},
    reportDatabaseState: vi.fn(),
    ...overrides,
  };
}

/** An Operation waiting for typed confirmation, as `liveItemFromOperation` would build it. */
export function confirmationItem(operationId: string, phrase: string): LiveItem {
  return {
    id: `operation:${operationId}`,
    source: 'operation',
    recordId: operationId,
    title: 'Stop Database orders-primary',
    subject: 'orders-primary',
    status: 'awaiting_confirmation',
    statusLabel: 'Awaiting approval',
    phase: 'needs_confirmation',
    tone: 'warning',
    steps: [],
    startedAt: '2026-11-27T12:00:00.000Z',
    completedAt: null,
    errorMessage: null,
    diff: null,
    detail: null,
    detailLabel: null,
    confirmation: {
      phrase,
      prompt: `prod is a Protected Environment. Type ${phrase} to stop this database.`,
      actionLabel: 'Stop database',
      destructive: true,
    },
  };
}

/** jsdom lacks these browser APIs that the live activity bar and focused activity card use. */
export function stubBrowserApis() {
  vi.stubGlobal('IntersectionObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {};
  }
  if (!window.matchMedia) {
    window.matchMedia = ((query: string) => ({
      matches: false, media: query, onchange: null,
      addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
  }
}
