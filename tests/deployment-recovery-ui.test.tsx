// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { Deployment } from '../packages/core/src/deployments';

const refreshMock = vi.fn(async () => undefined);
const sendWithOverridesMock = vi.fn(async (..._args: unknown[]) => ({}));

vi.mock('@/components/workspace/workspace-context', () => ({
  useWorkspace: () => ({
    target: { id: 'ct-1', projectId: 'my-proj', defaultRegion: 'europe-west1' },
    refresh: refreshMock,
    notify: vi.fn(),
    resourceName: (id: string) => (id === 'svc-1' ? { name: 'api-web', kind: 'service' } : id === 'job-1' ? { name: 'db-migrate', kind: 'job' } : undefined),
  }),
}));

vi.mock('@/components/project-access', () => ({
  useProjectAccess: () => ({ gate: () => null }),
}));

vi.mock('@/lib/api', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api')>('@/lib/api');
  return {
    ...actual,
    sendWithOverrides: (...args: unknown[]) => sendWithOverridesMock(...args),
  };
});

import { DeploymentActions } from '../apps/web/src/components/workspace/deployment-actions';

afterEach(() => {
  cleanup();
  refreshMock.mockClear();
  sendWithOverridesMock.mockClear();
});

function baseDeployment(overrides: Partial<Deployment> = {}): Deployment {
  return {
    id: 'dep-1',
    organizationId: 'org-1',
    environmentId: 'env-1',
    managedResourceId: 'svc-1',
    sourceType: 'git',
    commitSha: 'abcdef1234567890',
    status: 'building',
    buildSubmitted: true,
    errorMessage: 'Build lost track.',
    createdAt: '2026-12-10T10:00:00.000Z',
    ...overrides,
  } as Deployment;
}

describe('DeploymentActions recovery UX', () => {
  test('Cloud Build recovery links to Google Cloud Build and uses plain solo-dev button labels', async () => {
    render(<DeploymentActions deployment={baseDeployment({ buildId: 'build-42' })} />);
    const link = screen.getByRole('link', { name: /Open Cloud Build/i });
    expect(link.getAttribute('href')).toBe('https://console.cloud.google.com/cloud-build/builds/build-42?project=my-proj');
    expect(screen.getByRole('button', { name: 'Watch this build' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Check build again' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Check build again' }));
    await waitFor(() => expect(sendWithOverridesMock).toHaveBeenCalledWith(
      '/api/environments/env-1/deployments',
      expect.objectContaining({ action: 'recover_build', deploymentId: 'dep-1', resolution: 'resume', buildId: 'build-42' }),
    ));
  });

  test('Migration recovery links to Cloud Run Job executions and preserves confirmation and note gates', async () => {
    render(
      <DeploymentActions
        deployment={baseDeployment({
          status: 'migrating',
          buildSubmitted: false,
          migrationSubmitted: true,
          migrationJobId: 'job-1',
          migrationOperationKnown: false,
          errorMessage: 'Migration status unknown.',
        })}
      />,
    );
    const link = screen.getByRole('link', { name: /Open Cloud Run Job/i });
    expect(link.getAttribute('href')).toBe('https://console.cloud.google.com/run/jobs/details/europe-west1/db-migrate/executions?project=my-proj');

    fireEvent.click(screen.getByRole('button', { name: 'Mark migration failed' }));
    const confirmButton = screen.getByRole('button', { name: 'Confirm failure' }) as HTMLButtonElement;
    expect(confirmButton.disabled).toBe(true);

    fireEvent.change(screen.getByLabelText(/How you checked that the migration stopped/i), {
      target: { value: 'Checked Cloud Run Job executions; no run active.' },
    });
    fireEvent.change(screen.getByLabelText(/Enter db-migrate to confirm/i), {
      target: { value: 'db-migrate' },
    });
    expect(confirmButton.disabled).toBe(false);
    fireEvent.click(confirmButton);

    await waitFor(() => expect(sendWithOverridesMock).toHaveBeenCalledWith(
      '/api/environments/env-1/deployments',
      expect.objectContaining({
        action: 'recover_migration',
        deploymentId: 'dep-1',
        resolution: 'mark_failed',
        evidence: 'Checked Cloud Run Job executions; no run active.',
        confirmationText: 'db-migrate',
      }),
    ));
  });
});
