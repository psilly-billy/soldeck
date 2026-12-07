// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import {
  FOREIGN_INSTALL_EXPLANATION, FOREIGN_INSTALL_LABEL, HOLDS_SOLDECK_STATE_REFUSAL,
  type ExternalResource, type ManagedResource,
} from '../packages/core/src/index';
import { buildResourceMap } from '../apps/web/src/components/workspace/resource-map-model';
import {
  ForeignInstallNotice, foreignInstallCount, SystemBadge, SystemResourcesGroup, SYSTEM_GROUP_TITLE,
} from '../apps/web/src/components/workspace/system-resources';

afterEach(cleanup);

const now = '2026-12-01T10:00:00Z';
const region = 'europe-west1';

function external(id: string, kind: ExternalResource['resourceType'], options?: Partial<ExternalResource>): ExternalResource {
  return {
    id, nativeName: id, resourceType: kind, metadata: {}, cloudTargetId: 'target', projectId: 'project', organizationId: 'org',
    cloudTargetDisplayName: 'Project', ownership: 'external', region, status: 'ready',
    consoleUrl: 'https://console.cloud.google.com/', lastSyncedAt: now, ...options,
  };
}

const foreign = { label: FOREIGN_INSTALL_LABEL, reason: FOREIGN_INSTALL_EXPLANATION, environmentId: 'other-env' };
const managed: ManagedResource = {
  id: 'web', name: 'web', organizationId: 'org', environmentId: 'env', resourceType: 'service', computeDriver: null,
  status: 'healthy', spec: {}, appliedTopology: {}, consoleUrl: null, createdAt: now, updatedAt: now,
};

function map() {
  return buildResourceMap({
    managed: [managed],
    external: [
      external('their-db', 'database', { foreignInstall: foreign }),
      external('their-secret', 'secret', { foreignInstall: foreign }),
      external('uploads', 'bucket'),
      external('acme-soldeck-state', 'bucket', { system: { role: 'state_bucket', label: 'Soldeck system', reason: 'State.' } }),
    ],
    changes: [], environmentId: null, targetId: 'target', projectId: 'project', region,
  });
}

describe('Resources managed by another Soldeck install', () => {
  it('keeps them off the map and out of ordinary lists', () => {
    const graph = map();
    expect(graph.nodes.map(node => node.name).sort()).toEqual(['uploads', 'web']);
    expect(graph.system.map(row => row.name).sort()).toEqual(['acme-soldeck-state', 'their-db', 'their-secret']);
  });

  it('lists them read-only in their own group, with the badge, the explanation and no links or actions', () => {
    render(<SystemResourcesGroup resources={map().system} environmentId="env" />);
    const group = screen.getByRole('region', { name: FOREIGN_INSTALL_LABEL });
    expect(within(group).getByText('their-db')).toBeTruthy();
    expect(within(group).getByText('their-secret')).toBeTruthy();
    expect(group.querySelectorAll('[data-foreign-install-badge]')).toHaveLength(2);
    expect(within(group).getAllByText(FOREIGN_INSTALL_EXPLANATION)).toHaveLength(2);
    expect(group.querySelectorAll('a, button')).toHaveLength(0);
    // Soldeck's own resources stay in their own group, without the foreign rows.
    const system = screen.getByRole('region', { name: SYSTEM_GROUP_TITLE });
    expect(within(system).queryByText('their-db')).toBeNull();
    expect(within(system).getByText('acme-soldeck-state')).toBeTruthy();
  });

  it('shows only the foreign group when there are no system resources', () => {
    const rows = map().system.filter(row => row.name !== 'acme-soldeck-state');
    render(<SystemResourcesGroup resources={rows} />);
    expect(screen.getByRole('region', { name: FOREIGN_INSTALL_LABEL })).toBeTruthy();
    expect(screen.queryByRole('region', { name: SYSTEM_GROUP_TITLE })).toBeNull();
  });

  it('shows a calm project notice with the count, and nothing when there are none', () => {
    const resources = [external('a', 'database', { foreignInstall: foreign }), external('b', 'bucket')];
    expect(foreignInstallCount(resources)).toBe(1);
    const { container, rerender } = render(<ForeignInstallNotice count={foreignInstallCount(resources)} />);
    const notice = screen.getByRole('status');
    expect(notice.textContent).toBe('Another Soldeck install also manages resources in this project (1). They are shown read-only here.');
    rerender(<ForeignInstallNotice count={0} />);
    expect(container.textContent).toBe('');
  });

  it('labels a bucket that holds Soldeck state as such', () => {
    render(<SystemBadge reason={HOLDS_SOLDECK_STATE_REFUSAL} label="Holds Soldeck records" />);
    const badge = document.querySelector('[data-system-badge]');
    expect(badge?.textContent).toBe('Holds Soldeck records');
    expect(badge?.getAttribute('title')).toBe(HOLDS_SOLDECK_STATE_REFUSAL);
  });
});
