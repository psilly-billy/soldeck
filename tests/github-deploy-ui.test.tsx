// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://soldeck.example"}

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { GitHubDeployForm } from '../apps/web/src/components/services/github-deploy-form';

const environmentId = '57280f26-6199-40ee-a1ec-fe9c9fd705af';
const deployPath = `/api/environments/${environmentId}/github-deploy`;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function pickerResponse(url: string) {
  // The Google account check: unanswered here, so nothing is gated by a permission.
  if (url.includes('/api/cloud-targets/')) return Response.json({ error: 'Not checked in this test.' }, { status: 503 });
  const params = new URL(url, 'https://soldeck.example').searchParams;
  expect(params.get('environmentId')).toBe(environmentId);
  if (params.has('repositoryId')) return Response.json({ items: ['main', 'release'] });
  if (params.has('installationId')) {
    return Response.json({ items: [{ id: '51', name: 'octocat/Project_API', private: true, defaultBranch: 'main' }] });
  }
  return Response.json({ available: true, installations: [{ id: '42', accountLogin: 'octocat' }] });
}

async function chooseRepository() {
  await screen.findByRole('option', { name: '•••••••/Project_API (private)' });
  fireEvent.change(screen.getByRole('combobox', { name: 'GitHub repository' }), { target: { value: '51' } });
}

it('defaults to the selected repository branch and reuses the request ID when a deployment is retried', async () => {
  const submissions: Array<Record<string, unknown>> = [];
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url, init) => {
    if (url === deployPath) {
      submissions.push(JSON.parse(String(init?.body)));
      if (submissions.length === 1) return Response.json({ error: 'Connection interrupted. Try again.' }, { status: 503 });
      return Response.json({ resourceId: 'managed-service' }, { status: 202 });
    }
    return pickerResponse(String(url));
  });
  vi.stubGlobal('fetch', fetch);
  render(<GitHubDeployForm environmentId={environmentId} cloudTargetId="target-1" canInstall />);
  const initialDeploy = screen.getByRole<HTMLButtonElement>('button', { name: 'Deploy' });
  expect(initialDeploy.disabled || initialDeploy.getAttribute('aria-disabled') === 'true').toBe(true);
  const connect = await screen.findByRole('link', { name: /Connect another GitHub account/ });
  expect(connect.getAttribute('href')).toBe(`/api/github/app/start?environmentId=${environmentId}`);
  expect(connect.getAttribute('target')).toBe('_blank');
  await chooseRepository();
  expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'Branch' }).value).toBe('main');
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Service name' }).value).toBe('project-api');
  expect(screen.getByRole<HTMLInputElement>('checkbox', { name: 'Deploy on push' }).checked).toBe(false);

  fireEvent.click(screen.getByRole('button', { name: 'Deploy' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Retry deploy' }));
  await waitFor(() => expect(submissions).toHaveLength(2));
  expect(submissions[0]).toEqual(submissions[1]);
  expect(submissions[1]).toEqual({
    installationId: '42', repositoryId: '51', repository: 'octocat/Project_API', branch: 'main',
    name: 'project-api', buildStrategy: 'auto', automaticDeploy: false, exposure: 'authenticated', requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
  });
  expect((await screen.findByRole('link', { name: 'View Service' })).getAttribute('href')).toBe('/services/managed/managed-service');
});

it('requires the protected Environment name and links to provisioning plan review', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url, init) => {
    if (url !== deployPath) return pickerResponse(String(url));
    expect(JSON.parse(String(init?.body))).toMatchObject({ confirmationText: 'production', automaticDeploy: true, pushDetection: 'webhook' });
    return Response.json({ resourceId: 'managed-service' }, { status: 202 });
  });
  vi.stubGlobal('fetch', fetch);
  render(<GitHubDeployForm environmentId={environmentId} cloudTargetId="target-1" canInstall protectedName="production" />);
  await chooseRepository();
  // Protected: the new revision gets no traffic, including deploys started by a push, and the review says so.
  expect(screen.getByTestId('protected-no-traffic').textContent).toMatch(/deploy without traffic, including deploys started by a push/);
  expect(screen.getByTestId('deploy-summary').textContent).toMatch(/gets no traffic until you promote it/);
  expect(screen.getByTestId('deploy-summary').textContent).not.toMatch(/100% of traffic/);
  const deploy = screen.getByRole<HTMLButtonElement>('button', { name: 'Deploy' });
  expect(deploy.disabled).toBe(true);
  fireEvent.change(screen.getByRole('textbox', { name: 'Type production to approve the Git source' }), { target: { value: 'production' } });
  fireEvent.click(screen.getByRole('checkbox', { name: 'Deploy on push' }));
  fireEvent.click(screen.getByText('Advanced deployment settings'));
  const detection = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Deployment detection' });
  expect(detection.value).toBe('poll');
  expect(screen.getByText(/A running Soldeck worker checks GitHub every 5 minutes/)).toBeTruthy();
  fireEvent.change(detection, { target: { value: 'webhook' } });
  fireEvent.click(deploy);
  expect((await screen.findByRole('link', { name: 'Review change in workspace' })).getAttribute('href'))
    .toBe(`/projects/target-1/environments/${environmentId}?tab=resources&kind=service`);
  expect(screen.getByText(/starts without traffic/)).toBeTruthy();
});

it('keeps the standard-environment review unchanged: 100% of traffic and no protected note', async () => {
  vi.stubGlobal('fetch', vi.fn<typeof globalThis.fetch>().mockImplementation(async url => pickerResponse(String(url))));
  render(<GitHubDeployForm environmentId={environmentId} cloudTargetId="target-1" canInstall />);
  await chooseRepository();
  expect(screen.queryByTestId('protected-no-traffic')).toBeNull();
  expect(screen.getByTestId('deploy-summary').textContent).toMatch(/sends 100% of traffic to the new revision/);
  // The review says where the images and revisions this deploy adds are cleaned up.
  expect(screen.getByText(/How many of its images and revisions are kept is set in this environment's Settings, under Image cleanup\./)).toBeTruthy();
});

it('offers first-time setup when the organization has no GitHub accounts', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ available: true, installations: [] })));
  render(<GitHubDeployForm environmentId={environmentId} cloudTargetId="target-1" canInstall />);
  expect((await screen.findByRole('link', { name: /Connect a GitHub account/ })).getAttribute('target')).toBe('_blank');
});

it('refreshes the accounts in the original form on return from setup', async () => {
  let installed = false;
  vi.stubGlobal('fetch', vi.fn(async input => installed ? pickerResponse(String(input))
    : Response.json({ available: true, installations: [] })));
  render(<GitHubDeployForm environmentId={environmentId} cloudTargetId="target-1" canInstall />);
  const link = await screen.findByRole('link', { name: /Connect a GitHub account/ });
  link.addEventListener('click', event => event.preventDefault());
  fireEvent.click(link);
  installed = true;
  fireEvent.focus(window);
  await chooseRepository();
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Deploy' }).disabled).toBe(false);
});

it('keeps repository selection available on a phone when account setup uses desktop loopback', async () => {
  vi.stubGlobal('fetch', vi.fn(async input => {
    const query = new URL(String(input), 'https://soldeck.example').searchParams;
    return query.has('installationId') ? pickerResponse(String(input))
      : Response.json({ available: true, setupOrigin: 'http://127.0.0.1:3000', installations: [{ id: '42', accountLogin: 'octocat' }] });
  }));
  render(<GitHubDeployForm environmentId={environmentId} cloudTargetId="target-1" canInstall />);
  await chooseRepository();
  expect(screen.queryByRole('link', { name: /Connect another GitHub account/ })).toBeNull();
  fireEvent.click(screen.getByText('Connect another GitHub account'));
  expect(screen.getByText(/on that computer to add an account/)).toBeTruthy();
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Deploy' }).disabled).toBe(false);
});
