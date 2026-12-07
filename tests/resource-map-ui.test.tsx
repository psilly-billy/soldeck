// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { ResourceMap } from '../apps/web/src/components/workspace/resource-map-tab';
import type { MapNode } from '../apps/web/src/components/workspace/resource-map-model';
import type { WorkspaceResource } from '../apps/web/src/components/workspace/model';

afterEach(cleanup);

const database: WorkspaceResource = {
  key: 'external:orders', id: 'orders', name: 'orders', origin: 'external', kind: 'database', region: 'europe-west1',
  status: 'healthy', statusLabel: 'Healthy', tone: 'success', updatedAt: '2026-11-30T10:00:00Z',
  consoleUrl: null, provisioned: true, busy: false, lastError: null,
};
const api: MapNode = {
  key: 'managed:api', name: 'api', kind: 'service', origin: 'managed', region: 'europe-west1',
  status: 'Live', tone: 'success',
};
const orders: MapNode = {
  key: database.key, name: database.name, kind: database.kind, origin: database.origin, region: database.region,
  status: database.statusLabel, tone: database.tone, resource: database,
};

test('follows connected resources, moves focus, and filters links by scope', () => {
  render(<ResourceMap
    environment="production" environmentId="env-prod" ready lastSyncedAt={null} syncing={false}
    map={{
      nodes: [api, orders],
      connections: [{ from: api.key, to: orders.key, label: 'Database binding', evidence: 'Applied configuration' }],
    }}
  />);
  const details = screen.getByRole('complementary', { name: 'Selected resource' });
  expect(within(details).getByRole('heading', { name: 'api' })).toBeTruthy();

  fireEvent.click(within(details).getByRole('button', { name: /outgoing to orders/i }));
  const node = screen.getByRole('button', { name: /^orders, Database/i });
  expect(document.activeElement).toBe(node);
  expect(node.getAttribute('aria-pressed')).toBe('true');
  expect(within(details).getByRole('button', { name: /incoming from api/i })).toBeTruthy();

  expect(within(details).getByRole('link', { name: /Open resource/ }).getAttribute('href'))
    .toBe('/databases/external/orders?env=env-prod');

  fireEvent.click(screen.getByRole('button', { name: 'Existing in GCP' }));
  expect(screen.queryByRole('button', { name: /^api, Service/i })).toBeNull();
  expect(within(details).queryByRole('button', { name: /incoming from api/i })).toBeNull();
  expect(within(details).getByText('No known connections in this view.')).toBeTruthy();
});

test('offers inventory sync when a project has no mapped resources', () => {
  const sync = vi.fn();
  render(<ResourceMap
    environment="production" ready lastSyncedAt={null} syncing={false}
    onSync={sync} map={{ nodes: [], connections: [] }}
  />);
  expect(screen.getByText('No deployed resources found')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Sync' }));
  expect(sync).toHaveBeenCalledOnce();
});
