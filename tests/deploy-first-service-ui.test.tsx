// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://soldeck.example"}

/**
 * Creating a Service from Deploy (container image or GitHub): the plain environment variables are
 * offered with the same editor and rules as Edit configuration, and the form says before it is sent
 * that creating the service waits for approval whenever the environment reviews its changes.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ContainerImageDeploy } from '../apps/web/src/components/services/container-image-deploy';
import { DeployFlow } from '../apps/web/src/components/services/deploy-flow';
import { GitHubDeployForm } from '../apps/web/src/components/services/github-deploy-form';
import { resetProjectAccessCache } from '../apps/web/src/components/project-access';
import { ALL_CHECKED_PERMISSIONS, summarizeProjectAccess } from '../packages/core/src/gcp-permissions';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resetProjectAccessCache();
});

const APPROVAL_HINT = /Creating the service also needs your approval in the workspace\./;
const IMAGE = `us-docker.pkg.dev/p/r/web@sha256:${'a'.repeat(64)}`;

function stubFetch(handler: (url: string, init?: RequestInit) => Promise<Response> | Response) {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (String(url).includes('/api/cloud-targets/') && String(url).includes('/access')) {
      return Response.json({ project: { cloudTargetId: 't-1', projectId: 'demo', name: 'Demo' },
        access: summarizeProjectAccess('demo', ALL_CHECKED_PERMISSIONS, 'you@example.com') });
    }
    return handler(String(url), init);
  }));
}

function githubHandler(submissions: Array<Record<string, unknown>>) {
  return (url: string, init?: RequestInit) => {
    if (url.endsWith('/github-deploy')) {
      submissions.push(JSON.parse(String(init?.body)));
      return Response.json({ resourceId: 'svc' }, { status: 202 });
    }
    const params = new URL(url, 'https://soldeck.example').searchParams;
    if (params.has('repositoryId')) return Response.json({ items: ['main'] });
    if (params.has('installationId')) return Response.json({ items: [{ id: '51', name: 'octocat/api', private: false, defaultBranch: 'main' }] });
    return Response.json({ available: true, installations: [{ id: '42', accountLogin: 'octocat' }] });
  };
}

function addVariable(name: string, value: string) {
  const variables = screen.getByRole('group', { name: /Environment variables/ });
  fireEvent.click(within(variables).getByRole('button', { name: 'Add variable' }));
  const rows = within(variables).getAllByLabelText(/^Variable name \d+$/).length;
  fireEvent.change(within(variables).getByLabelText(`Variable name ${rows}`), { target: { value: name } });
  fireEvent.change(within(variables).getByLabelText(`Variable value ${rows}`), { target: { value: value } });
}

describe('approval hint before a new service is created', () => {
  it('container image: shown when the environment reviews changes, not when it does not', () => {
    stubFetch(() => Response.json({}));
    const { unmount } = render(<ContainerImageDeploy environmentId="env-1" cloudTargetId="t-1" reviewChanges />);
    expect(screen.getByText(APPROVAL_HINT)).toBeTruthy();
    unmount();
    render(<ContainerImageDeploy environmentId="env-1" cloudTargetId="t-1" />);
    expect(screen.queryByText(APPROVAL_HINT)).toBeNull();
  });

  it('GitHub: shown when the environment reviews changes, and the request then points to the workspace to approve it', async () => {
    const submissions: Array<Record<string, unknown>> = [];
    stubFetch(githubHandler(submissions));
    render(<GitHubDeployForm environmentId="env-1" cloudTargetId="t-1" canInstall reviewChanges />);
    expect(screen.getByText(APPROVAL_HINT)).toBeTruthy();
    await screen.findByRole('option', { name: '•••••••/api' });
    fireEvent.change(screen.getByRole('combobox', { name: 'GitHub repository' }), { target: { value: '51' } });
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Deploy' }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Deploy' }));
    expect(await screen.findByRole('link', { name: 'Review change in workspace' })).toBeTruthy();
    cleanup();
    render(<GitHubDeployForm environmentId="env-1" cloudTargetId="t-1" canInstall />);
    expect(screen.queryByText(APPROVAL_HINT)).toBeNull();
  });
});

describe('the Deploy flow passes the review setting to both forms', () => {
  it.each(['image', 'github'] as const)('%s', source => {
    stubFetch(githubHandler([]));
    render(<DeployFlow cloudTargetId="t-1" environmentId="env-1" environments={[{ id: 'env-1', name: 'dev', protectionTier: 'standard' }]}
      initialSource={source} reviewChanges canInstall />);
    expect(screen.getByText(APPROVAL_HINT)).toBeTruthy();
  });
});

describe('environment variables on the first deploy', () => {
  it('container image: sends the variables with the new service, and refuses a reserved name before sending', async () => {
    const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
    stubFetch((url, init) => {
      posts.push({ url, body: JSON.parse(String(init?.body ?? '{}')) });
      return Response.json({ error: 'stop here' }, { status: 400 });
    });
    render(<ContainerImageDeploy environmentId="env-1" cloudTargetId="t-1" pollIntervalMs={1} />);
    expect(within(screen.getByRole('group', { name: /Environment variables/ })).getByText(/not secrets/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/^Image to deploy$/), { target: { value: IMAGE } });
    // The Google account check has answered.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Deploy' }).getAttribute('aria-disabled')).toBeNull());
    addVariable('K_SERVICE', 'x');
    fireEvent.click(screen.getByRole('button', { name: 'Deploy' }));
    await waitFor(() => expect(document.body.textContent).toContain('K_SERVICE is set by Cloud Run or Soldeck. Choose another name.'));
    expect(posts).toHaveLength(0);

    fireEvent.change(screen.getByLabelText('Variable name 1'), { target: { value: 'LOG_LEVEL' } });
    fireEvent.change(screen.getByLabelText('Variable value 1'), { target: { value: 'debug' } });
    fireEvent.click(screen.getByRole('button', { name: 'Deploy' }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0].url).toBe('/api/environments/env-1/services');
    expect(posts[0].body.env).toEqual([{ name: 'LOG_LEVEL', value: 'debug' }]);
  });

  it('container image: offers no variables when deploying to an existing service', () => {
    stubFetch(() => Response.json({}));
    render(<ContainerImageDeploy environmentId="env-1" cloudTargetId="t-1" target={{ id: 'svc-1', name: 'web', exposure: 'internal' }} />);
    expect(screen.queryByRole('group', { name: /Environment variables/ })).toBeNull();
  });

  it('GitHub: sends the variables with the request, and refuses a reserved name before sending', async () => {
    const submissions: Array<Record<string, unknown>> = [];
    stubFetch(githubHandler(submissions));
    render(<GitHubDeployForm environmentId="env-1" cloudTargetId="t-1" canInstall />);
    await screen.findByRole('option', { name: '•••••••/api' });
    fireEvent.change(screen.getByRole('combobox', { name: 'GitHub repository' }), { target: { value: '51' } });
    addVariable('PORT', '9000');
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Deploy' }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Deploy' }));
    await waitFor(() => expect(document.body.textContent).toContain('PORT is set by Cloud Run or Soldeck. Choose another name.'));
    expect(submissions).toHaveLength(0);

    fireEvent.change(screen.getByLabelText('Variable name 1'), { target: { value: 'NODE_ENV' } });
    fireEvent.change(screen.getByLabelText('Variable value 1'), { target: { value: 'production' } });
    fireEvent.click(screen.getByRole('button', { name: 'Retry deploy' }));
    await waitFor(() => expect(submissions).toHaveLength(1));
    expect(submissions[0].env).toEqual([{ name: 'NODE_ENV', value: 'production' }]);
  });
});
