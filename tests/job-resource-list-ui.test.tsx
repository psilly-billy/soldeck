// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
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

const provisionedJob: WorkspaceResource = {
  key: 'managed:11111111-1111-4111-8111-111111111111',
  id: '11111111-1111-4111-8111-111111111111',
  kind: 'job',
  origin: 'managed',
  name: 'nightly-etl',
  region: 'us-central1',
  status: 'active',
  statusLabel: 'Active',
  tone: 'success',
  provisioned: true,
  busy: false,
  consoleUrl: 'https://console.cloud.google.com/run/jobs',
  lastError: null,
  updatedAt: '2026-12-02T12:00:00.000Z',
};

const unprovisionedExternalJob: WorkspaceResource = {
  key: 'external:22222222-2222-4222-8222-222222222222',
  id: '22222222-2222-4222-8222-222222222222',
  kind: 'job',
  origin: 'external',
  name: 'pending-job',
  region: 'us-central1',
  status: 'provisioning',
  statusLabel: 'Provisioning',
  tone: 'progress',
  provisioned: false,
  busy: false,
  consoleUrl: null,
  lastError: null,
  updatedAt: '2026-12-02T12:00:00.000Z',
};

describe('ResourcesTab job rows', () => {
  it('renders Open links for provisioned and unprovisioned jobs and routes Run to Job Detail', () => {
    useWorkspaceMock.mockReturnValue({
      resources: [provisionedJob, unprovisionedExternalJob],
      resourceKind: 'workloads',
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
      environment: { id: 'env-1', name: 'dev', protectionTier: 'standard' },
      target: { id: 't-1', projectId: 'soldeck-sandbox', displayName: 'Sandbox', status: 'healthy' },
    });

    render(<ResourcesTab />);

    expect(screen.getByRole('link', { name: 'nightly-etl' }).getAttribute('href'))
      .toBe('/jobs/managed/11111111-1111-4111-8111-111111111111');
    expect(screen.getByRole('link', { name: 'Run nightly-etl' }).getAttribute('href'))
      .toBe('/jobs/managed/11111111-1111-4111-8111-111111111111?action=run');
    expect(screen.getByRole('link', { name: 'pending-job' }).getAttribute('href'))
      .toBe('/jobs/external/22222222-2222-4222-8222-222222222222?env=env-1');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Run pending-job' }).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: /Details for/ })).toBeNull();
  });
});
