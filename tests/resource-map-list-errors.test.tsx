// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://soldeck.example"}

/**
 * Map > List when the batched read of the other Environments fails: the whole request failing
 * shows one error with Try again (not a blank list); one Environment failing shows the others
 * and marks that one inline with its own error and Retry.
 */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ManagedResource } from '../packages/core/src';
import { ResourceMapTab } from '../apps/web/src/components/workspace/resource-map-tab';

const TARGET_ID = '11111111-1111-4111-8111-111111111111';
const CURRENT = { id: 'env-0', name: 'production' };
const environments = [CURRENT, { id: 'env-1', name: 'staging' }, { id: 'env-2', name: 'preview' }];

vi.mock('../apps/web/src/components/workspace/workspace-context', async importOriginal => ({
  ...await importOriginal<typeof import('../apps/web/src/components/workspace/workspace-context')>(),
  useWorkspace: () => ({
    target: { id: TARGET_ID, projectId: 'soldeck-sandbox', displayName: 'Sandbox', defaultRegion: 'us-central1' },
    environment: CURRENT, environments, contextEnvParam: CURRENT.id,
    managed: [], external: [], changes: [], ownershipChanges: [], operations: [], liveDatabaseStates: {},
    ready: true, lastSyncedAt: null, syncing: false, sync: vi.fn(),
  }),
}));

function service(environmentId: string): ManagedResource {
  return {
    id: `${environmentId}-web`, organizationId: 'org', environmentId, resourceType: 'service', name: `${environmentId}-web`,
    computeDriver: 'cloud_run', status: 'healthy', spec: { name: `${environmentId}-web` }, consoleUrl: null,
    createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
  } as unknown as ManagedResource;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Map > List errors', () => {
  it('shows an error with Try again instead of a blank list when the request fails, and recovers', async () => {
    let fail = true;
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url === `/api/cloud-targets/${TARGET_ID}/managed-resources`) {
        if (fail) return Response.json({ error: 'Project resources request failed. Try again.' }, { status: 500 });
        return Response.json({ resources: [service('env-1'), service('env-2')], failedEnvironments: [] });
      }
      return Response.json({ states: {} });
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<ResourceMapTab />);

    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText("Couldn't load the resource list")).toBeTruthy();
    expect(within(alert).getByText('Project resources request failed. Try again.')).toBeTruthy();
    const button = within(alert).getByRole('button', { name: 'Try again' });
    button.focus();
    expect(document.activeElement).toBe(button);

    fail = false;
    await act(async () => { fireEvent.click(button); });
    expect(await screen.findByRole('button', { name: /^env-2-web,/ })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/managed-resources'))).toHaveLength(2);
  });

  it('renders the environments that loaded and marks a failed one inline with its own Retry', async () => {
    let stagingFails = true;
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url === `/api/cloud-targets/${TARGET_ID}/managed-resources`) {
        return Response.json({
          resources: [service('env-2')],
          failedEnvironments: [{ environmentId: 'env-1', error: "Soldeck couldn't read this environment's resources. Try again." }],
        });
      }
      if (url === `/api/cloud-targets/${TARGET_ID}/managed-resources?environments=env-1`) {
        return Response.json(stagingFails
          ? { resources: [], failedEnvironments: [{ environmentId: 'env-1', error: 'Still unavailable.' }] }
          : { resources: [service('env-1')], failedEnvironments: [] });
      }
      return Response.json({ states: {} });
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<ResourceMapTab />);

    // The environment that loaded is drawn.
    expect(await screen.findByRole('button', { name: /^env-2-web,/ })).toBeTruthy();
    const alert = screen.getByRole('alert');
    expect(within(alert).getByText("Couldn't load resources in staging")).toBeTruthy();
    expect(screen.getByRole('button', { name: 'staging (not loaded)' })).toBeTruthy();

    // A retry that fails again keeps the inline error, with the new cause.
    await act(async () => { fireEvent.click(within(alert).getByRole('button', { name: 'Retry staging' })); });
    expect(await screen.findByText(/Still unavailable\./)).toBeTruthy();

    stagingFails = false;
    await act(async () => { fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: 'Retry staging' })); });
    expect(await screen.findByRole('button', { name: /^env-1-web,/ })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', { name: 'staging' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^env-2-web,/ })).toBeTruthy();
    // Only the failed environment was read again.
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/managed-resources'))).toHaveLength(1);
  });
});
