// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://soldeck.example"}

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MapView } from '../apps/web/src/lib/workspace-urls';
import { MapTab, MapTabBadge } from '../apps/web/src/components/workspace/map-tab';
import { OpenDriftProvider } from '../apps/web/src/components/workspace/open-drift-context';

const TARGET_ID = '11111111-1111-4111-8111-111111111111';
const setMapView = vi.fn();
let mapView: MapView = 'diagram';
let mapChanges: unknown[] = [];
let mapLastSyncedAt: string | null = null;
const mapSync = vi.fn();

vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({
  useWorkspace: () => ({
    target: { id: TARGET_ID, projectId: 'soldeck-sandbox', displayName: 'Sandbox', defaultRegion: 'us-central1' },
    environment: { id: 'env-1', name: 'production' },
    architecture: null,
    resources: [], managed: [], external: [], changes: mapChanges,
    ready: true, inventoryReady: true, inventoryError: '', syncing: false, lastSyncedAt: mapLastSyncedAt,
    operations: [], liveDatabaseStates: {},
    sync: mapSync, refreshInventory: vi.fn(), inspect: vi.fn(), notify: vi.fn(),
    mapView,
    setMapView,
  }),
}));

function openItem(id: string) {
  return {
    id,
    cloudTargetId: TARGET_ID,
    discoveryId: 'disc',
    changeKey: `service:us-central1:${id}`,
    identity: { projectId: 'soldeck-sandbox', resourceType: 'service', region: 'us-central1', nativeName: `svc-${id}` },
    scope: '*',
    kind: 'changed',
    classification: 'out_of_band',
    before: null,
    after: null,
    correlations: [],
    observedAt: '2026-12-02T15:00:00.000Z',
    status: 'open',
    version: 1,
    updatedAt: '2026-12-02T15:00:00.000Z',
    updatedBy: 'discovery-worker',
    resolutionNote: null,
    links: { consoleUrl: 'https://console.cloud.google.com/', inspectHref: null, remediationHref: null },
  };
}

function renderMap() {
  return render(
    <OpenDriftProvider targetId={TARGET_ID}>
      <div data-testid="tab-trigger">Map<MapTabBadge /></div>
      <MapTab />
    </OpenDriftProvider>,
  );
}

beforeEach(() => {
  setMapView.mockReset();
  mapSync.mockReset();
  mapView = 'diagram';
  mapChanges = [];
  mapLastSyncedAt = null;
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    items: [openItem('a'), openItem('b')], nextCursor: null, latestComparison: null,
  })));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Map tab', () => {
  it('switches views through the toggle and shows the open drift count on the toggle and the tab', async () => {
    renderMap();
    const toggle = screen.getByRole('group', { name: 'Map view' });
    expect(within(toggle).getByRole('button', { name: 'Diagram' }).getAttribute('aria-pressed')).toBe('true');

    await within(toggle).findByText('open changes detected outside Soldeck');
    const attention = within(toggle).getByRole('button', { name: /^Outside changes/ });
    expect(attention.textContent).toContain('2');
    expect(attention.getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByTestId('tab-trigger').textContent).toContain('2');

    // The diagram view renders the architecture map; the old hidden "Resources" button is gone.
    expect(screen.getByRole('heading', { name: 'Architecture map' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Resources' })).toBeNull();

    fireEvent.click(within(toggle).getByRole('button', { name: 'List' }));
    expect(setMapView).toHaveBeenLastCalledWith('list');
    fireEvent.click(attention);
    expect(setMapView).toHaveBeenLastCalledWith('changes');
  });

  it('shows changes detected outside Soldeck in the Attention view', async () => {
    mapView = 'changes';
    renderMap();
    expect(await screen.findByText('svc-a')).toBeTruthy();
    expect(screen.getByRole('heading', { name: /Changes detected outside Soldeck/ })).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Map view' })).toBeTruthy();
  });

  it('says how many resources changed since the last sync and offers Sync (not on the Outside changes view)', async () => {
    mapLastSyncedAt = '2026-12-01T00:00:00.000Z';
    mapChanges = [
      { id: 'c1', resourceId: 'db-1', status: 'succeeded', action: 'plan_apply', createdAt: '2026-12-02T00:00:00.000Z', completedAt: '2026-12-02T00:05:00.000Z' },
      { id: 'c2', resourceId: 'web-1', status: 'succeeded', action: 'destroy', createdAt: '2026-12-02T00:00:00.000Z', completedAt: '2026-12-02T00:06:00.000Z' },
    ];
    mapView = 'list';
    renderMap();
    const notice = screen.getByText('2 resources changed since the last sync.').closest<HTMLElement>('[role="status"]')!;
    fireEvent.click(within(notice).getByRole('button', { name: 'Sync' }));
    expect(mapSync).toHaveBeenCalledTimes(1);

    cleanup();
    mapView = 'changes';
    renderMap();
    expect(screen.queryByText(/changed since the last sync/)).toBeNull();
    await screen.findByText('svc-a');
  });

  it('hides the badge when nothing is open', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ items: [], nextCursor: null, latestComparison: null })));
    renderMap();
    const toggle = screen.getByRole('group', { name: 'Map view' });
    expect(await within(toggle).findByRole('button', { name: 'Outside changes' })).toBeTruthy();
    expect(screen.getByTestId('tab-trigger').textContent).toBe('Map');
  });
});
