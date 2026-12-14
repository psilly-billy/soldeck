// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { resolvePageAuthMock, getApplicationsRuntimeMock, getManagedResourcesMock, getExternalResourcesServiceMock } = vi.hoisted(() => ({
  resolvePageAuthMock: vi.fn(),
  getApplicationsRuntimeMock: vi.fn(),
  getManagedResourcesMock: vi.fn(),
  getExternalResourcesServiceMock: vi.fn(),
}));

vi.mock('@/server-auth', () => ({ resolvePageAuth: resolvePageAuthMock }));
vi.mock('@/runtime', () => ({ getApplicationsRuntime: getApplicationsRuntimeMock }));
vi.mock('@/managed-resources-api', () => ({ getManagedResources: getManagedResourcesMock }));
vi.mock('@/external-resources-api', () => ({ getExternalResourcesService: getExternalResourcesServiceMock }));
vi.mock('@/github-app-api', () => ({ githubAppSetupAvailable: () => true }));
vi.mock('@/components/auth-gate', () => ({ AuthGate: () => <div data-testid="auth-gate">auth</div> }));
vi.mock('@/components/services/github-deploy-form', () => ({
  GitHubDeployForm: () => <div data-testid="github-form" />,
}));

import DeployPage from '../apps/web/src/app/projects/[id]/environments/[envId]/deploy/page';

const target = { id: 't-1', organizationId: 'org-1', projectId: 'sandbox', displayName: 'Sandbox', defaultRegion: 'us-central1', status: 'healthy', diagnostics: [], disconnectedAt: null };
const environment = { id: 'env-1', organizationId: 'org-1', applicationId: 'app-1', name: 'staging', cloudTargetId: 't-1', protectionTier: 'standard' };
const service = (id: string, name: string, overrides: Record<string, unknown> = {}) => ({
  id, name, resourceType: 'service', environmentId: 'env-1', appliedTopology: {}, status: 'healthy', spec: {}, ...overrides,
});
const listForEnvironment = vi.fn();

function setup({ protectionTier = 'standard' }: { protectionTier?: string } = {}) {
  resolvePageAuthMock.mockResolvedValue({ status: 'authenticated', actor: { organizationId: 'org-1', actor: 'o' } });
  getApplicationsRuntimeMock.mockResolvedValue({
    getEnvironmentOverview: vi.fn().mockResolvedValue({ environment: { ...environment, protectionTier }, cloudTarget: target }),
    listProjectEnvironments: vi.fn().mockResolvedValue([{ ...environment, protectionTier, applicationName: 'sandbox', isDefault: true }]),
  });
  listForEnvironment.mockResolvedValue([
    service('svc-9', 'web'),
    service('svc-8', 'legacy', { adoption: { identity: { nativeName: 'legacy' } } }),
    service('db-1', 'db', { resourceType: 'database' }),
  ]);
  getManagedResourcesMock.mockResolvedValue({ listForEnvironment });
  getExternalResourcesServiceMock.mockResolvedValue({ listForCloudTarget: vi.fn().mockResolvedValue([
    { id: 'ext-1', resourceType: 'service', nativeName: 'billing', region: 'us-central1', status: 'ready', metadata: {} },
  ]) });
}

const open = async (query: Record<string, string>) =>
  render(await DeployPage({ params: Promise.resolve({ id: 't-1', envId: 'env-1' }), searchParams: Promise.resolve(query) }));

beforeEach(() => {
  cleanup();
  vi.clearAllMocks();
  setup();
});

describe('Deploy page: target service from the link', () => {
  it('preselects ?service= and sends Cancel back to that service', async () => {
    await open({ source: 'image', service: 'svc-9' });
    expect(listForEnvironment).toHaveBeenCalledWith('env-1');
    expect(screen.getByRole<HTMLInputElement>('radio', { name: /^web/ }).checked).toBe(true);
    expect(screen.getByTestId('deploy-summary').textContent).toBe('Updates web: new revision, sends 100% of traffic to it.');
    expect(screen.getByRole('link', { name: 'Cancel' }).getAttribute('href')).toBe('/services/managed/svc-9');
  });

  it('opens with "without traffic" for ?traffic=none', async () => {
    await open({ source: 'image', service: 'svc-9', traffic: 'none' });
    expect(screen.getByRole<HTMLInputElement>('checkbox', { name: /Deploy without traffic/ }).checked).toBe(true);
  });

  it('cancels to the workspace without ?service=', async () => {
    await open({ source: 'image' });
    expect(screen.getByRole<HTMLInputElement>('radio', { name: /New service/ }).checked).toBe(true);
    expect(screen.getByRole('link', { name: 'Cancel' }).getAttribute('href')).toBe('/projects/t-1/environments/env-1');
  });

  it('does not preselect an adopted service and says why', async () => {
    await open({ source: 'image', service: 'svc-8' });
    expect(screen.getByRole<HTMLInputElement>('radio', { name: /New service/ }).checked).toBe(true);
    expect(screen.getByText(/Soldeck cannot deploy to legacy here\. Adopted from GCP: it keeps its configuration in GCP, so Soldeck does not deploy to it\./)).toBeTruthy();
    expect(screen.getByRole<HTMLInputElement>('radio', { name: /^legacy/ }).disabled).toBe(true);
  });

  it.each([
    ['a service of another environment or project', 'svc-elsewhere'],
    ['a service that exists only in GCP', 'ext-1'],
    ['a resource that is not a service', 'db-1'],
  ])('does not preselect %s', async (_label, id) => {
    await open({ source: 'image', service: id });
    expect(screen.getByRole<HTMLInputElement>('radio', { name: /New service/ }).checked).toBe(true);
    expect(screen.getByText(/The service in the link is not in this environment/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Cancel' }).getAttribute('href')).toBe('/projects/t-1/environments/env-1');
  });

  it('still offers a new service when the services cannot be read', async () => {
    getManagedResourcesMock.mockRejectedValue(new Error('database down'));
    getExternalResourcesServiceMock.mockRejectedValue(new Error('database down'));
    await open({ source: 'image', service: 'svc-9' });
    expect(screen.getByRole<HTMLInputElement>('radio', { name: /New service/ }).checked).toBe(true);
    expect(screen.getAllByRole('radio', { name: /./ }).filter(radio => (radio as HTMLInputElement).name === 'deploy-target')).toHaveLength(1);
  });

  it.each(['standard', 'protected'])('offers the targets in a %s environment (no Soldeck role to check)', async protectionTier => {
    setup({ protectionTier });
    await open({ source: 'image', service: 'svc-9' });
    expect(listForEnvironment).toHaveBeenCalledWith('env-1');
    expect(screen.getByRole<HTMLInputElement>('radio', { name: /^web/ }).checked).toBe(true);
    expect(screen.queryByText(/Soldeck (operator|administrator)/)).toBeNull();
  });

  it('blocks a disconnected project, even with ?service=', async () => {
    setup();
    getApplicationsRuntimeMock.mockResolvedValue({
      getEnvironmentOverview: vi.fn().mockResolvedValue({ environment, cloudTarget: { ...target, disconnectedAt: new Date() } }),
      listProjectEnvironments: vi.fn().mockResolvedValue([]),
    });
    await open({ source: 'image', service: 'svc-9' });
    expect(screen.getByText('Reconnect this GCP project from Projects to deploy a Service.')).toBeTruthy();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(listForEnvironment).not.toHaveBeenCalled();
    expect(screen.getByRole('link', { name: 'Back' })).toBeTruthy();
  });

  it('keeps the typed environment name on a Protected environment', async () => {
    setup({ protectionTier: 'protected' });
    await open({ source: 'image', service: 'svc-9' });
    expect(screen.getByLabelText(/^Type staging to confirm/)).toBeTruthy();
    expect((screen.getByRole('button', { name: /^Deploy$/ }) as HTMLButtonElement).disabled).toBe(true);
  });
});
