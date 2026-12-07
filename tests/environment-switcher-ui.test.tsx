// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectEnvironment } from '../packages/core/src/applications';

const { workspace } = vi.hoisted(() => ({ workspace: { current: {} as Record<string, unknown> } }));
vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({ useWorkspace: () => workspace.current }));

import { EnvironmentSwitcher, environmentSuffixes } from '../apps/web/src/components/workspace/environment-switcher';

const base = { organizationId: 'org-1', cloudTargetId: 't-1' };
const environments: ProjectEnvironment[] = [
  { ...base, id: '11111111-0000-0000-0000-000000000000', applicationId: 'a1', applicationName: 'sandbox', name: 'default', protectionTier: 'standard', isDefault: true },
  { ...base, id: '22222222-0000-0000-0000-000000000000', applicationId: 'a1', applicationName: 'sandbox', name: 'prod', protectionTier: 'protected', isDefault: false },
  { ...base, id: '33333333-0000-0000-0000-000000000000', applicationId: 'a2', applicationName: 'legacy-group', name: 'default', protectionTier: 'standard', isDefault: false },
];

function setup(overrides: Record<string, unknown> = {}, disconnected = false) {
  workspace.current = {
    target: { id: 't-1', projectId: 'sandbox' },
    environment: environments[0],
    environments,
    tab: 'deployments',
    ...overrides,
  };
  render(<EnvironmentSwitcher disconnected={disconnected} />);
  fireEvent.click(screen.getByRole('button', { name: /Switch environment/ }));
}

afterEach(cleanup);

describe('EnvironmentSwitcher', () => {
  it('lists every environment with default, protection and duplicate-name hints, keeping the tab', async () => {
    setup();
    const items = await screen.findAllByRole('menuitem');
    const links = items.filter(item => item.getAttribute('href'));
    expect(links.map(link => link.getAttribute('href'))).toEqual([
      '/projects/t-1/environments/11111111-0000-0000-0000-000000000000?tab=deployments',
      '/projects/t-1/environments/22222222-0000-0000-0000-000000000000?tab=deployments',
      '/projects/t-1/environments/33333333-0000-0000-0000-000000000000?tab=deployments',
    ]);
    expect(links[0].getAttribute('aria-current')).toBe('page');
    expect(links[0].textContent).toContain('Default');
    expect(links[1].textContent).toContain('Protected');
    expect(links[2].textContent).toContain('legacy-group');
    expect(document.body.textContent).not.toMatch(/application/i);
    expect(screen.getByRole('menuitem', { name: /New environment/ })).toBeTruthy();
  });

  it('keeps "New environment" available (Soldeck records only) and disables it only for a disconnected project', async () => {
    setup();
    await screen.findAllByRole('menuitem');
    let item = screen.getByRole('menuitem', { name: /New environment/ });
    expect(item.getAttribute('aria-disabled')).not.toBe('true');
    cleanup();
    setup({}, true);
    await screen.findAllByRole('menuitem');
    item = screen.getByRole('menuitem', { name: /New environment/ });
    expect(item.getAttribute('aria-disabled')).toBe('true');
    expect(item.textContent).toContain('Reconnect this GCP project from Projects to create an environment.');
  });

  it('disambiguates repeated names only', () => {
    const suffixes = environmentSuffixes(environments);
    expect(suffixes.get(environments[0].id)).toBe('sandbox');
    expect(suffixes.get(environments[2].id)).toBe('legacy-group');
    expect(suffixes.has(environments[1].id)).toBe(false);
  });

  it('acts as "Open environment" on the project area, linking to each environment workspace and showing New environment', async () => {
    workspace.current = {
      scope: 'project',
      contextEnvParam: environments[1].id,
      target: { id: 't-1', projectId: 'sandbox' },
      environment: environments[1],
      environments,
      tab: 'billing',
    };
    render(<EnvironmentSwitcher disconnected={false} scope="project" />);
    fireEvent.click(screen.getByRole('button', { name: 'Open environment' }));
    const items = await screen.findAllByRole('menuitem');
    const links = items.filter(item => item.getAttribute('href'));
    expect(links.map(link => link.getAttribute('href'))).toEqual([
      '/projects/t-1/environments/11111111-0000-0000-0000-000000000000',
      '/projects/t-1/environments/22222222-0000-0000-0000-000000000000',
      '/projects/t-1/environments/33333333-0000-0000-0000-000000000000',
    ]);
    expect(links.every(link => !link.getAttribute('aria-current'))).toBe(true);
    expect(links[1].textContent).toContain('Recent');
    expect(screen.getByRole('menuitem', { name: /New environment/ })).toBeTruthy();
  });
});
