// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://soldeck.example"}

/**
 * Map > List shows every Environment of the project. It reads the other Environments' resources
 * and their databases' live state with a fixed number of requests, however many Environments and
 * resources the project has (it used to send 5 per Environment plus 1 per database).
 */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ManagedResource } from '../packages/core/src';
import { ResourceMapTab } from '../apps/web/src/components/workspace/resource-map-tab';

const TARGET_ID = '11111111-1111-4111-8111-111111111111';
const CURRENT = { id: 'env-0', name: 'env-0' };
let environments: Array<{ id: string; name: string }> = [CURRENT];

vi.mock('../apps/web/src/components/workspace/workspace-context', async importOriginal => ({
  ...await importOriginal<typeof import('../apps/web/src/components/workspace/workspace-context')>(),
  useWorkspace: () => ({
    target: { id: TARGET_ID, projectId: 'example-project', displayName: 'Sandbox', defaultRegion: 'us-central1' },
    environment: CURRENT, environments, contextEnvParam: CURRENT.id,
    managed: [], external: [], changes: [], ownershipChanges: [], operations: [], liveDatabaseStates: {},
    ready: true, lastSyncedAt: null, syncing: false, sync: vi.fn(),
  }),
}));

function resource(environmentId: string, resourceType: ManagedResource['resourceType'], name: string): ManagedResource {
  return {
    id: `${environmentId}-${name}`, organizationId: 'org', environmentId, resourceType, name,
    computeDriver: resourceType === 'service' || resourceType === 'job' ? 'cloud_run' : null,
    status: 'healthy', spec: { name }, consoleUrl: null,
    createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
  } as unknown as ManagedResource;
}

/** Renders the List view for a project with `count` other Environments, each with one of every kind. */
async function renderList(count: number) {
  environments = [CURRENT, ...Array.from({ length: count }, (_, index) => ({ id: `env-${index + 1}`, name: `env-${index + 1}` }))];
  const others = environments.slice(1);
  const fetchMock = vi.fn(async (input: string | URL) => {
    const url = String(input);
    if (url === `/api/cloud-targets/${TARGET_ID}/managed-resources`) {
      // The current Environment's resources come from the workspace; the hook keeps only the others.
      return Response.json({ failedEnvironments: [], resources: [CURRENT, ...others].flatMap(environment => (['service', 'job', 'database', 'secret', 'bucket'] as const)
        .map(kind => resource(environment.id, kind, `${environment.id}-${kind}`))) });
    }
    if (url.startsWith(`/api/cloud-targets/${TARGET_ID}/database-states?ids=`)) {
      const ids = decodeURIComponent(url.split('ids=')[1]).split(',');
      return Response.json({ states: Object.fromEntries(ids.map(id => [id, { state: 'RUNNABLE', activationPolicy: 'NEVER' }])) });
    }
    return Response.json({ error: `Unexpected request ${url}` }, { status: 500 });
  });
  vi.stubGlobal('fetch', fetchMock);
  render(<ResourceMapTab />);
  // Every other Environment's service is drawn, and its database shows the live (stopped) state.
  expect(await screen.findByRole('button', { name: new RegExp(`^env-${count}-service,`) })).toBeTruthy();
  await vi.waitFor(() => expect(screen.getByRole('button', { name: new RegExp(`^env-${count}-database,.*Stopped`) })).toBeTruthy());
  return fetchMock.mock.calls.map(([url]) => String(url));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Map > List requests', () => {
  it('sends the same small number of requests for 1 or 30 other Environments', async () => {
    const few = await renderList(1);
    cleanup();
    const many = await renderList(30);

    for (const urls of [few, many]) {
      expect(urls.filter(url => url.endsWith('/managed-resources'))).toHaveLength(1);
      expect(urls.filter(url => url.includes('/database-states?'))).toHaveLength(1);
      expect(urls.some(url => url.startsWith('/api/environments/') || url.startsWith('/api/databases/'))).toBe(false);
    }
    expect(many.length).toBe(few.length);
    expect(many.length).toBeLessThanOrEqual(2);
    // All 30 databases' state came back in that one request.
    expect(decodeURIComponent(many.find(url => url.includes('/database-states?'))!).split('ids=')[1].split(',')).toHaveLength(30);
  });
});
