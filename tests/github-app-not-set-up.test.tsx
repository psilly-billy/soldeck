// @vitest-environment jsdom
/**
 * A fresh install has no GitHub App. The Deploy page must not open on a dead end: it opens on
 * "Container image", which needs nothing set up, and every place that would use GitHub says what
 * is missing and links the guide, with the same sentence the server answers with.
 */
import path from 'node:path';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { resolvePageAuthMock, getApplicationsRuntimeMock, getManagedResourcesMock, getExternalResourcesServiceMock, githubAvailable } = vi.hoisted(() => ({
  resolvePageAuthMock: vi.fn(),
  getApplicationsRuntimeMock: vi.fn(),
  getManagedResourcesMock: vi.fn(),
  getExternalResourcesServiceMock: vi.fn(),
  githubAvailable: { value: false },
}));

vi.mock('@/server-auth', () => ({ resolvePageAuth: resolvePageAuthMock }));
vi.mock('@/runtime', () => ({ getApplicationsRuntime: getApplicationsRuntimeMock }));
vi.mock('@/managed-resources-api', () => ({ getManagedResources: getManagedResourcesMock }));
vi.mock('@/external-resources-api', () => ({ getExternalResourcesService: getExternalResourcesServiceMock }));
vi.mock('@/github-app-api', () => ({ githubAppSetupAvailable: () => githubAvailable.value }));
vi.mock('@/components/auth-gate', () => ({ AuthGate: () => <div data-testid="auth-gate">auth</div> }));

import DeployPage from '../apps/web/src/app/projects/[id]/environments/[envId]/deploy/page';
import GitHubDeployPage from '../apps/web/src/app/projects/[id]/environments/[envId]/github-deploy/page';
import { GitHubSourcePicker } from '../apps/web/src/components/services/github-source-picker';
import { GITHUB_APP_GUIDE_PATH, GITHUB_APP_GUIDE_SECTION, GITHUB_APP_NOT_SET_UP } from '../apps/web/src/components/services/github-app-setup';
import { resetProjectAccessCache } from '../apps/web/src/components/project-access';
import { accessAnswer } from './project-access-fixtures';

const target = { id: 't-1', organizationId: 'org-1', projectId: 'sandbox', displayName: 'Sandbox', defaultRegion: 'us-central1', status: 'healthy', diagnostics: [], disconnectedAt: null };
const environment = { id: 'env-1', organizationId: 'org-1', applicationId: 'app-1', name: 'staging', cloudTargetId: 't-1', protectionTier: 'standard' };
const params = Promise.resolve({ id: 't-1', envId: 'env-1' });

beforeEach(() => {
  githubAvailable.value = false;
  resolvePageAuthMock.mockResolvedValue({ status: 'authenticated', actor: { organizationId: 'org-1', actor: 'o' } });
  getApplicationsRuntimeMock.mockResolvedValue({
    getEnvironmentOverview: vi.fn().mockResolvedValue({ environment, cloudTarget: target }),
    listProjectEnvironments: vi.fn().mockResolvedValue([{ ...environment, applicationName: 'sandbox', isDefault: true }]),
  });
  getManagedResourcesMock.mockResolvedValue({ listForEnvironment: vi.fn().mockResolvedValue([]) });
  getExternalResourcesServiceMock.mockResolvedValue({ listForCloudTarget: vi.fn().mockResolvedValue([]) });
  vi.stubGlobal('fetch', vi.fn(async (url: string) => String(url).includes('/access')
    ? Response.json(accessAnswer({ cloudTargetId: 't-1' }))
    : Response.json({ available: false, installations: [] })));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  resetProjectAccessCache();
});

const sourceRadio = (name: RegExp) => screen.getByRole<HTMLInputElement>('radio', { name });

describe('Deploy page without a GitHub App', () => {
  it('opens on Container image, which needs nothing set up', async () => {
    render(await DeployPage({ params, searchParams: Promise.resolve({}) }));
    expect(sourceRadio(/Container image/).checked).toBe(true);
    expect(screen.getByLabelText(/^Image to deploy$/)).toBeTruthy();
    expect(screen.queryByTestId('github-app-not-set-up')).toBeNull();
  });

  it('also opens the older GitHub link on Container image', async () => {
    render(await GitHubDeployPage({ params, searchParams: Promise.resolve({}) }));
    expect(sourceRadio(/Container image/).checked).toBe(true);
  });

  it('keeps GitHub when the link asks for it, and says what is missing and where the guide is in the Soldeck folder', async () => {
    render(await DeployPage({ params, searchParams: Promise.resolve({ source: 'github' }) }));
    expect(sourceRadio(/GitHub repository/).checked).toBe(true);
    expect(screen.getByTestId('github-app-not-set-up').textContent).toBe(GITHUB_APP_NOT_SET_UP);
    // A path, not a link to one copy on GitHub: it is right for a fork and a private copy too.
    expect(screen.getByTestId('github-app-guide').textContent).toContain(`${GITHUB_APP_GUIDE_PATH} in the Soldeck folder`);
    expect(document.querySelector('a[href*="github.com"]')).toBeNull();
    expect(screen.getByRole('button', { name: 'Deploy a container image instead' })).toBeTruthy();
    // No page in Soldeck holds these settings: the text must not send the user looking for one.
    expect(document.body.textContent).not.toMatch(/Soldeck settings|GitHub App settings of this/);
  });

  it('still opens on GitHub when the GitHub App is set up', async () => {
    githubAvailable.value = true;
    render(await DeployPage({ params, searchParams: Promise.resolve({}) }));
    expect(sourceRadio(/GitHub repository/).checked).toBe(true);
    expect(screen.queryByTestId('github-app-not-set-up')).toBeNull();
  });
});

describe('GitHub picker without a GitHub App', () => {
  it('shows the same notice and the guide, with no Retry that could never help', async () => {
    render(<GitHubSourcePicker resourceId="svc-1" canInstall selection={{ installationId: '', repositoryId: '', repository: '', branch: '' }}
      onChange={() => {}} />);
    expect((await screen.findByTestId('github-app-not-set-up')).textContent).toBe(GITHUB_APP_NOT_SET_UP);
    expect(screen.getByTestId('github-app-guide').textContent).toContain(GITHUB_APP_GUIDE_PATH);
    expect(screen.queryByRole('button', { name: /Retry/ })).toBeNull();
  });
});

describe('the guide', () => {
  it('names a file and a section that exist in the Soldeck folder', async () => {
    const { readFile } = await import('node:fs/promises');
    const guide = await readFile(path.join(process.cwd(), ...GITHUB_APP_GUIDE_PATH.split('/')), 'utf8');
    expect(guide.split(/\r?\n/)).toContain(`## ${GITHUB_APP_GUIDE_SECTION}`);
  });
});
