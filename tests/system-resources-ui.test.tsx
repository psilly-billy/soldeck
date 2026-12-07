// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExternalResource, ManagedResource } from '../packages/core/src/index';
import { buildResourceMap } from '../apps/web/src/components/workspace/resource-map-model';
import { ResourceMap } from '../apps/web/src/components/workspace/resource-map-tab';
import {
  splitSystemResources, SystemBadge, SystemResourcesGroup, SYSTEM_GROUP_TITLE,
} from '../apps/web/src/components/workspace/system-resources';

afterEach(cleanup);

const now = '2026-12-01T10:00:00Z';
const region = 'europe-west1';
const stateReason = "This bucket holds Soldeck's records of every resource it manages. Deleting or emptying it would break Soldeck for this project.";

function external(id: string, kind: ExternalResource['resourceType'], options?: Partial<ExternalResource>): ExternalResource {
  return {
    id, nativeName: id, resourceType: kind, metadata: {}, cloudTargetId: 'target', projectId: 'project', organizationId: 'org',
    cloudTargetDisplayName: 'Project', ownership: 'external', region, status: 'ready',
    consoleUrl: 'https://console.cloud.google.com/', lastSyncedAt: now, ...options,
  };
}

function managed(id: string, environmentId: string): ManagedResource {
  return {
    id, name: id, organizationId: 'org', environmentId, resourceType: 'service', computeDriver: null, status: 'healthy',
    spec: {}, appliedTopology: {}, consoleUrl: null, createdAt: now, updatedAt: now,
  };
}

const stateBucket = external('acme-soldeck-state', 'bucket', {
  system: { role: 'state_bucket', label: 'Soldeck system', reason: stateReason },
});

function map(environmentId: string | null = null) {
  return buildResourceMap({
    managed: [managed('web', 'env-prod'), managed('worker', 'env-dev')],
    external: [stateBucket, external('uploads', 'bucket')],
    changes: [], environmentId, targetId: 'target', projectId: 'project', region,
  });
}

describe('Soldeck system resources in the UI', () => {
  it('keeps system resources out of the map and lists them in their own group', () => {
    const graph = map();
    expect(graph.nodes.map(node => node.name)).toEqual(expect.arrayContaining(['web', 'worker', 'uploads']));
    expect(graph.nodes.map(node => node.name)).not.toContain('acme-soldeck-state');
    expect(graph.system.map(row => row.name)).toEqual(['acme-soldeck-state']);
    const { ordinary, system } = splitSystemResources(graph.system);
    expect(ordinary).toHaveLength(0);
    expect(system).toHaveLength(1);
  });

  it('shows the group with the badge and reason, and no actions', () => {
    render(<SystemResourcesGroup resources={map().system} environmentId="env-prod" />);
    const group = screen.getByRole('region', { name: SYSTEM_GROUP_TITLE });
    expect(within(group).getByText('acme-soldeck-state')).toBeTruthy();
    expect(within(group).getByText(stateReason)).toBeTruthy();
    expect(group.querySelector('[data-system-badge]')?.getAttribute('title')).toBe(stateReason);
    expect(within(group).queryByRole('button')).toBeNull();
    expect(document.body.textContent).not.toMatch(/Existing in GCP/);
  });

  it('describes the bucket Soldeck moved its state away from as the previous location, next to the new one', () => {
    const formerReason = 'Soldeck kept its records in this bucket before it moved them to acme-soldeck-state. It keeps a copy, and Soldeck no longer writes here. Soldeck will not delete it.';
    const graph = buildResourceMap({
      managed: [],
      external: [stateBucket, external('acme-tfstate', 'bucket', {
        system: { role: 'former_state_bucket', label: 'Previous records location (kept)', reason: formerReason },
      })],
      changes: [], environmentId: null, targetId: 'target', projectId: 'project', region,
    });
    expect(graph.system.map(row => row.name).sort()).toEqual(['acme-soldeck-state', 'acme-tfstate']);
    render(<SystemResourcesGroup resources={graph.system} />);
    const group = screen.getByRole('region', { name: SYSTEM_GROUP_TITLE });
    const oldRow = within(group).getByText('acme-tfstate').closest('li')!;
    expect(within(oldRow).getByText('Previous records location (kept)')).toBeTruthy();
    expect(within(oldRow).getByText(formerReason)).toBeTruthy();
    expect(oldRow.textContent).not.toContain("records of every resource");
    const newRow = within(group).getByText('acme-soldeck-state').closest('li')!;
    expect(within(newRow).getByText(stateReason)).toBeTruthy();
    expect(within(group).queryByRole('button')).toBeNull();
  });

  it('lists the GitHub webhook service with Soldeck system resources, not on the map', () => {
    const webhookReason = 'This Cloud Run service receives GitHub pushes for Soldeck. Deleting or changing it from here would stop deploys from GitHub.';
    const graph = buildResourceMap({
      managed: [managed('web', 'env-prod')],
      external: [
        external('soldeck-github-webhook', 'service', { system: { role: 'webhook_service', label: 'Soldeck system', reason: webhookReason } }),
        external('soldeck-github-webhook-2', 'service'),
      ],
      changes: [], environmentId: null, targetId: 'target', projectId: 'project', region,
    });
    expect(graph.system.map(row => row.name)).toEqual(['soldeck-github-webhook']);
    expect(graph.nodes.map(node => node.name)).toEqual(expect.arrayContaining(['web', 'soldeck-github-webhook-2']));
    expect(graph.nodes.map(node => node.name)).not.toContain('soldeck-github-webhook');
    render(<SystemResourcesGroup resources={graph.system} />);
    const group = screen.getByRole('region', { name: SYSTEM_GROUP_TITLE });
    expect(within(group).getByText('soldeck-github-webhook')).toBeTruthy();
    expect(within(group).getByText(webhookReason)).toBeTruthy();
    expect(within(group).queryByRole('button')).toBeNull();
  });

  it('renders nothing when there are no system resources, and the badge reads "Soldeck system"', () => {
    const { container } = render(<SystemResourcesGroup resources={[]} />);
    expect(container.innerHTML).toBe('');
    render(<SystemBadge reason="Why" />);
    expect(screen.getByText('Soldeck system').closest('[data-system-badge]')?.getAttribute('title')).toBe('Why');
  });
});

describe('Map > List is project-wide', () => {
  const environments = [{ id: 'env-prod', name: 'production' }, { id: 'env-dev', name: 'development' }];

  it('defaults to All environments, filters by environment chip, and keeps the system group below', () => {
    render(<ResourceMap map={map()} environment="production" environmentId="env-prod" ready lastSyncedAt={null}
      syncing={false} environments={environments} />);
    const chips = screen.getByRole('group', { name: 'Environment' });
    expect(within(chips).getByRole('button', { name: 'All environments' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText(/Resources Soldeck manages in every Environment of this project/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /^web,/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /^worker,/ })).toBeTruthy();

    fireEvent.click(within(chips).getByRole('button', { name: 'development' }));
    expect(screen.queryByRole('button', { name: /^web,/ })).toBeNull();
    expect(screen.getByRole('button', { name: /^worker,/ })).toBeTruthy();
    // Resources in no environment stay visible under any environment.
    expect(screen.getByRole('button', { name: /^uploads,/ })).toBeTruthy();
    expect(screen.getByText('development', { selector: 'span' })).toBeTruthy();

    expect(screen.getByRole('region', { name: SYSTEM_GROUP_TITLE })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^acme-soldeck-state,/ })).toBeNull();
  });

  it('names the environment a selected resource belongs to', () => {
    render(<ResourceMap map={map()} environment="production" environmentId="env-prod" ready lastSyncedAt={null}
      syncing={false} environments={environments} />);
    fireEvent.click(screen.getByRole('button', { name: /^worker,/ }));
    const details = screen.getByRole('complementary', { name: 'Selected resource' });
    expect(within(details).getByText(/\(development\)/)).toBeTruthy();
  });

  it('shows no environment chips for a project with one environment', () => {
    render(<ResourceMap map={map('env-prod')} environment="production" environmentId="env-prod" ready lastSyncedAt={null}
      syncing={false} environments={[environments[0]]} />);
    expect(screen.queryByRole('group', { name: 'Environment' })).toBeNull();
    expect(screen.getByText('production', { selector: 'span' })).toBeTruthy();
  });
});
