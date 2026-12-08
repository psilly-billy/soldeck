// @vitest-environment jsdom
/**
 * What an account sees where a Git source uses a GitHub connection it did not make
 * (docs/adr/0007-github-connections-belong-to-a-google-account.md): a notice with the reason and
 * the way out, the control that changes the source disabled with that reason, Deploy still there.
 */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GITHUB_CONNECTION_REQUIRED_MESSAGE, type GitDeploymentSourceSummary } from '../packages/core/src';

let workspace: Record<string, unknown> = {};
vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({ useWorkspace: () => workspace }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => <a href={href} {...props}>{children}</a>,
}));

import { githubConnectionReason } from '../apps/web/src/components/services/github-source-picker';
import { ServiceGitDeployment } from '../apps/web/src/components/services/service-git-deployment';
import { DeploymentsTab } from '../apps/web/src/components/workspace/deployments-tab';

const config = { sourceType: 'git_cloud_build', repo: 'octocat/shop', branch: 'main', buildStrategy: 'dockerfile',
  githubInstallationId: '42', githubRepositoryId: '51', automaticDeploy: false } as const;
const sourceWith = (githubConnection: GitDeploymentSourceSummary['githubConnection']): GitDeploymentSourceSummary =>
  ({ authorized: false, config, githubConnection });

/** A blocked control stays focusable so its reason can be reached: it is marked `aria-disabled`, not removed from the tab order. */
const blocked = (button: HTMLButtonElement) => button.disabled || button.getAttribute('aria-disabled') === 'true';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('a Git source that uses another Google account\'s GitHub connection', () => {
  const props = {
    url: '/deployments', resourceId: 'svc', permissionReason: null, protectedName: null, promotionPaused: false,
    migrationJobs: [], trafficPercent: () => 0, onSaved: vi.fn(), onRevisions: vi.fn(),
  };
  const configure = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Configure Git source' });

  it('says so in the same words as the refusal, and only for a connection that is not this account\'s', () => {
    expect(githubConnectionReason('other')).toBe(GITHUB_CONNECTION_REQUIRED_MESSAGE);
    expect(githubConnectionReason('yours')).toBeNull();
    expect(githubConnectionReason(null)).toBeNull();
    expect(githubConnectionReason(undefined)).toBeNull();
    // Plain words, the way out, and no address of the account that made the connection.
    expect(GITHUB_CONNECTION_REQUIRED_MESSAGE).toContain('another Google account');
    expect(GITHUB_CONNECTION_REQUIRED_MESSAGE).toContain('Connect GitHub with this account');
    expect(GITHUB_CONNECTION_REQUIRED_MESSAGE).toContain('Deployments from it keep working');
    expect(GITHUB_CONNECTION_REQUIRED_MESSAGE).not.toContain('@');
  });

  it('shows the notice on the Service page and disables changing the source, with the reason', () => {
    const github = vi.spyOn(globalThis, 'fetch');
    render(<ServiceGitDeployment {...props} githubAppAvailable source={sourceWith('other')} />);

    expect(screen.getByTestId('github-connection-notice').textContent).toBe(GITHUB_CONNECTION_REQUIRED_MESSAGE);
    expect(screen.getByText('GitHub connection of another Google account')).toBeTruthy();
    // The way out: connect GitHub with this account, for this Service.
    expect(screen.getByRole('link', { name: /Connect GitHub/ }).getAttribute('href')).toBe('/api/github/app/start?serviceId=svc');

    const button = configure();
    expect(blocked(button)).toBe(true);
    expect(button.closest('[data-gated]')?.getAttribute('title')).toBe(GITHUB_CONNECTION_REQUIRED_MESSAGE);
    expect(document.getElementById(button.getAttribute('aria-describedby')!)?.textContent).toBe(GITHUB_CONNECTION_REQUIRED_MESSAGE);
    // Clicking it opens nothing and asks the server nothing.
    fireEvent.click(button);
    expect(screen.queryByRole('button', { name: /^Save/ })).toBeNull();
    expect(screen.queryByText('Repository')).toBeNull();
    expect(github).not.toHaveBeenCalled();
    // The source itself is still shown.
    expect(screen.getByText('main')).toBeTruthy();
  });

  it('keeps the disabled control when the page opens after a GitHub setup that did not connect this account', () => {
    render(<ServiceGitDeployment {...props} githubAppAvailable githubSetup="denied" source={sourceWith('other')} />);
    expect(blocked(configure())).toBe(true);
    expect(screen.getByTestId('github-connection-notice')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Save/ })).toBeNull();
  });

  it('shows the notice without the link when GitHub App setup is not configured on this install', () => {
    render(<ServiceGitDeployment {...props} source={sourceWith('other')} />);
    expect(screen.getByTestId('github-connection-notice')).toBeTruthy();
    expect(screen.queryByRole('link', { name: /Connect GitHub/ })).toBeNull();
  });

  it('shows no notice and leaves the control usable for this account\'s own connection and for a source without the GitHub App', () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ available: true, installations: [] }));
    for (const source of [sourceWith('yours'), sourceWith(null),
      { authorized: false, config: { ...config, githubInstallationId: undefined, githubRepositoryId: undefined } }]) {
      const view = render(<ServiceGitDeployment {...props} githubAppAvailable source={source} />);
      expect(screen.queryByTestId('github-connection-notice')).toBeNull();
      expect(blocked(configure())).toBe(false);
      expect(configure().closest('[data-gated]')).toBeNull();
      view.unmount();
    }
  });

  it('a missing Google Cloud permission is still the first reason given', () => {
    render(<ServiceGitDeployment {...props} permissionReason="Your Google account doesn't have run.services.update in Demo."
      source={sourceWith('other')} />);
    expect(configure().closest('[data-gated]')?.getAttribute('title')).toBe("Your Google account doesn't have run.services.update in Demo.");
    expect(screen.getByTestId('github-connection-notice')).toBeTruthy();
  });

  it('on a protected Environment with another account\'s GitHub connection, tells the user to connect GitHub first', () => {
    const otherView = render(<ServiceGitDeployment {...props} protectedName="prod" githubAppAvailable source={sourceWith('other')} />);
    expect(screen.getByText(
      'Authorize this Git source for prod: connect GitHub with this account first, then open Configure Git source and type the Environment name.',
    )).toBeTruthy();
    otherView.unmount();

    render(<ServiceGitDeployment {...props} protectedName="prod" githubAppAvailable source={sourceWith('yours')} />);
    expect(screen.getByText(
      'Authorize this Git source for prod: open Configure Git source and type the Environment name.',
    )).toBeTruthy();
  });

  describe('on the Deployments tab', () => {
    const managed = [
      { id: 'svc-1', resourceType: 'service', name: 'web', status: 'healthy', spec: {} },
      { id: 'job-1', resourceType: 'job', name: 'migrate', status: 'healthy', spec: {} },
    ];
    const tab = (sources: unknown[], options: { protectedEnvironment?: boolean; envName?: string } = {}) => ({
      ready: true, deployments: [], deploymentSources: sources, deploymentProtectionNames: {}, liveItems: [],
      environment: { id: 'env-1', name: options.envName ?? 'staging' }, target: { id: 't-1' },
      protectedEnvironment: options.protectedEnvironment ?? false,
      managed, resourceName: () => undefined, refresh: vi.fn(), notify: vi.fn(),
    });

    it('shows the notice on the row and keeps Deploy available', () => {
      workspace = tab([{ managedResourceId: 'svc-1', ...sourceWith('other') }]);
      render(<DeploymentsTab />);
      const row = screen.getByRole('link', { name: 'web' }).closest('li')!;
      expect(within(row).getByTestId('github-connection-notice').textContent).toBe(GITHUB_CONNECTION_REQUIRED_MESSAGE);
      // Deploying what is configured needs no connection of this account.
      const deploy = within(row).getByRole<HTMLButtonElement>('button', { name: 'Deploy web' });
      expect(blocked(deploy)).toBe(false);
      expect(deploy.closest('[data-gated]')).toBeNull();
      // The other row has no such source and no notice.
      expect(within(screen.getByRole('link', { name: 'migrate' }).closest('li')!).queryByTestId('github-connection-notice')).toBeNull();
    });

    it('disables the row\'s own source control with the reason', () => {
      workspace = tab([{ managedResourceId: 'job-1', ...sourceWith('other') }]);
      render(<DeploymentsTab />);
      const row = screen.getByRole('link', { name: 'migrate' }).closest('li')!;
      const button = within(row).getByRole<HTMLButtonElement>('button', { name: 'Configure source for migrate' });
      expect(blocked(button)).toBe(true);
      expect(button.closest('[data-gated]')?.getAttribute('title')).toBe(GITHUB_CONNECTION_REQUIRED_MESSAGE);
      fireEvent.click(button);
      expect(screen.queryByRole('heading', { name: /Configure source|Connect repository/ })).toBeNull();
    });

    it('shows no notice for this account\'s own connection', () => {
      workspace = tab([{ managedResourceId: 'svc-1', ...sourceWith('yours') }, { managedResourceId: 'job-1', ...sourceWith(null) }]);
      render(<DeploymentsTab />);
      expect(screen.queryByTestId('github-connection-notice')).toBeNull();
      expect(blocked(screen.getByRole<HTMLButtonElement>('button', { name: 'Configure source for migrate' }))).toBe(false);
    });

    it('on a protected Environment with another account\'s GitHub connection, tells the user to connect GitHub first', () => {
      workspace = tab(
        [{ managedResourceId: 'svc-1', ...sourceWith('other') }, { managedResourceId: 'job-1', ...sourceWith('yours') }],
        { protectedEnvironment: true, envName: 'prod' },
      );
      render(<DeploymentsTab />);

      const otherRow = screen.getByRole('link', { name: 'web' }).closest('li')!;
      expect(within(otherRow).getByText(
        'Authorize this Git source for the protected environment: connect GitHub with this account in its source settings, then type the environment name there.',
      )).toBeTruthy();
      const otherDeploy = within(otherRow).getByRole<HTMLButtonElement>('button', { name: 'Deploy web' });
      expect(blocked(otherDeploy)).toBe(true);
      expect(otherDeploy.closest('[data-gated]')?.getAttribute('title')).toBe(
        'Authorize this Git source for the protected environment first: connect GitHub with this account in its source settings, then type the environment name there.',
      );

      const ownRow = screen.getByRole('link', { name: 'migrate' }).closest('li')!;
      expect(within(ownRow).getByText(
        'Authorize this Git source for the protected environment: open its source settings and type the environment name.',
      )).toBeTruthy();
      const ownDeploy = within(ownRow).getByRole<HTMLButtonElement>('button', { name: 'Deploy migrate' });
      expect(blocked(ownDeploy)).toBe(true);
      expect(ownDeploy.closest('[data-gated]')?.getAttribute('title')).toBe(
        'Authorize this Git source for the protected environment first: open its source settings and type the environment name.',
      );
    });
  });
});
