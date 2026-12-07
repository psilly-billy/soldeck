// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceResource } from '../apps/web/src/components/workspace/model';

const { useWorkspaceMock } = vi.hoisted(() => ({
  useWorkspaceMock: vi.fn(),
}));

vi.mock('@/components/workspace/workspace-context', () => ({
  useWorkspace: useWorkspaceMock,
}));

import { ResourcesTab } from '../apps/web/src/components/workspace/resources-tab';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const managedBucket: WorkspaceResource = {
  key: 'managed:11111111-1111-4111-8111-111111111111',
  id: '11111111-1111-4111-8111-111111111111',
  kind: 'bucket',
  origin: 'managed',
  name: 'managed-bucket-1',
  region: 'us-central1',
  status: 'active',
  statusLabel: 'Active',
  tone: 'success',
  provisioned: true,
  busy: false,
  lastError: null,
  updatedAt: '2026-12-02T12:00:00.000Z',
  consoleUrl: 'https://console.cloud.google.com/storage/browser/managed-bucket-1',
  managed: {
    id: '11111111-1111-4111-8111-111111111111',
    kind: 'bucket',
    name: 'managed-bucket-1',
    status: 'active',
    spec: { location: 'US' },
    updatedAt: '2026-12-02T12:00:00.000Z',
  } as never,
};

const externalBucket: WorkspaceResource = {
  key: 'external:22222222-2222-4222-8222-222222222222',
  id: '22222222-2222-4222-8222-222222222222',
  kind: 'bucket',
  origin: 'external',
  name: 'external-bucket-2',
  region: 'US',
  status: 'active',
  statusLabel: 'Active',
  tone: 'success',
  provisioned: true,
  busy: false,
  lastError: null,
  updatedAt: '2026-12-02T12:00:00.000Z',
  consoleUrl: 'https://console.cloud.google.com/storage/browser/external-bucket-2',
};

describe('ResourcesTab bucket rows', () => {
  it('links each bucket name to /buckets/[origin]/[id] for both managed and external buckets', () => {
    useWorkspaceMock.mockReturnValue({
      resources: [managedBucket, externalBucket],
      resourceKind: 'data',
      setResourceKind: vi.fn(),
      operations: [],
      ownershipChanges: [],
      liveDatabaseStates: {},
      locked: false,
      lockReason: null,
      inspect: vi.fn(),
      manageDatabase: vi.fn(),
      rotate: vi.fn(),
      openEdit: vi.fn(),
      openCreate: vi.fn(),
      askRemove: vi.fn(),
      openAdopt: vi.fn(),
      openRelease: vi.fn(),
      runOperation: vi.fn(),
      notify: vi.fn(),
      syncExternal: vi.fn(),
      syncing: false,
      environment: { id: 'env-1', name: 'dev', protectionTier: 'standard' },
      target: { id: 't-1', projectId: 'soldeck-sandbox', displayName: 'Sandbox', status: 'healthy' },
    });

    render(<ResourcesTab />);

    const managedLink = screen.getByRole('link', { name: 'managed-bucket-1' });
    const externalLink = screen.getByRole('link', { name: 'external-bucket-2' });
    expect(managedLink.getAttribute('href')).toBe('/buckets/managed/11111111-1111-4111-8111-111111111111');
    expect(externalLink.getAttribute('href')).toBe('/buckets/external/22222222-2222-4222-8222-222222222222?env=env-1');
    expect(screen.queryByRole('button', { name: 'Details for managed-bucket-1' })).toBeNull();
    expect(screen.getByRole('button', { name: 'More actions for managed-bucket-1' })).toBeTruthy();
    // Edit and Delete are no longer loose icon buttons on the row.
    expect(screen.queryByRole('button', { name: 'Edit managed-bucket-1' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete managed-bucket-1' })).toBeNull();
  });
});

describe('ResourcesTab row actions menu', () => {
  function workspace(overrides: Record<string, unknown> = {}) {
    return {
      resources: [managedBucket],
      resourceKind: 'data',
      setResourceKind: vi.fn(),
      operations: [],
      ownershipChanges: [],
      liveDatabaseStates: {},
      locked: false,
      lockReason: null,
      inspect: vi.fn(),
      manageDatabase: vi.fn(),
      rotate: vi.fn(),
      openForm: vi.fn(),
      askRemove: vi.fn(),
      openAdopt: vi.fn(),
      openRelease: vi.fn(),
      runOperation: vi.fn(),
      notify: vi.fn(),
      openActivity: vi.fn(),
      sync: vi.fn(),
      syncing: false,
      ready: true,
      environment: { id: 'env-1', name: 'dev', protectionTier: 'standard' },
      target: { id: 't-1', projectId: 'soldeck-sandbox', displayName: 'Sandbox', status: 'healthy', defaultRegion: 'us-central1' },
      ...overrides,
    };
  }

  async function openMenu(name: string) {
    const trigger = screen.getByRole('button', { name: `More actions for ${name}` });
    await act(async () => {
      fireEvent.click(trigger);
    });
    return screen.findByRole('menu');
  }

  it('offers labelled Edit and Delete items that open the existing sheet and dialog', async () => {
    const ws = workspace();
    useWorkspaceMock.mockReturnValue(ws);
    render(<ResourcesTab />);

    await openMenu('managed-bucket-1');
    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }));
    });
    expect(ws.openForm).toHaveBeenCalledWith('bucket', managedBucket);

    await openMenu('managed-bucket-1');
    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    });
    expect(ws.askRemove).toHaveBeenCalledWith(managedBucket);
  });

  it('disables Edit and Delete and shows the lock reason while structural changes are paused', async () => {
    useWorkspaceMock.mockReturnValue(workspace({ locked: true, lockReason: 'A structural change is applying.' }));
    render(<ResourcesTab />);

    const menu = await openMenu('managed-bucket-1');
    expect(menu.textContent).toContain('A structural change is applying.');
    expect(screen.getByRole('menuitem', { name: 'Edit' }).getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByRole('menuitem', { name: 'Delete' }).getAttribute('aria-disabled')).toBe('true');
  });
});
