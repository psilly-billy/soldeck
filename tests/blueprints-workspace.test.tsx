// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AppRouterContext, type AppRouterInstance,
} from '../apps/web/node_modules/next/dist/shared/lib/app-router-context.shared-runtime';
import { Workspace } from '../apps/web/src/components/workspace/workspace';

const mockRouter: AppRouterInstance = {
  back: vi.fn(),
  forward: vi.fn(),
  refresh: vi.fn(),
  push: vi.fn(),
  replace: vi.fn(),
  prefetch: vi.fn(),
  bfcacheId: 'test-bfcache',
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('Project APIs tab integration', () => {
  it('opens the Project APIs tab from initialLocation and displays enabled GCP APIs', async () => {
    const fetchMock = vi.fn((input: string | URL) => {
      const url = String(input);
      if (url.includes('/api/cloud-targets/') && url.endsWith('/apis')) {
        return Promise.resolve(jsonResponse({
          cloudTargetId: 'target-1',
          projectId: 'example-project',
          services: [
            { serviceName: 'run.googleapis.com', title: 'Cloud Run Admin API', state: 'ENABLED' },
            { serviceName: 'serviceusage.googleapis.com', title: 'Service Usage API', state: 'ENABLED' },
          ],
          complete: true,
          protectedEnvironments: [],
        }));
      }
      if (url.includes('/api/cloud-targets/') && url.endsWith('/iam')) {
        return Promise.resolve(jsonResponse({
          cloudTargetId: 'target-1',
          projectId: 'example-project',
          executionPrincipal: 'serviceAccount:soldeck@example-project.iam.gserviceaccount.com',
          catalogVersion: 1,
          onboardingRequired: false,
          capabilities: { status: 'unavailable', stale: false, data: null, observedAt: null },
          apis: { status: 'unavailable', stale: false, data: null, observedAt: null },
          policy: { status: 'unavailable', stale: false, data: null, observedAt: null },
          serviceAccounts: { status: 'unavailable', stale: false, data: null, observedAt: null },
          protectedEnvironments: [],
          viewer: { directBindings: [], caveat: '' },
          warnings: [],
          observedAt: null,
          attemptedAt: null,
          nextCheckAt: null,
        }));
      }
      if (url.includes('/api/cloud-targets/') && url.endsWith('/environments')) {
        return Promise.resolve(jsonResponse({ environments: [] }));
      }
      if (url.includes('/api/cloud-targets/') && url.endsWith('/discovery-schedule')) {
        return Promise.resolve(jsonResponse({
          cloudTargetId: 'target-1',
          enabled: false,
          intervalMinutes: 1440,
          nextRunAt: null,
          lastEnqueuedAt: null,
          lastDiscoveryId: null,
          updatedAt: '2026-12-03T10:00:00.000Z',
        }));
      }
      if (url.includes('/api/environments/')) {
        return Promise.resolve(jsonResponse({
          environment: {
            id: 'env-1',
            organizationId: 'org-1',
            applicationId: 'app-1',
            name: 'default',
            cloudTargetId: 'target-1',
            protectionTier: 'standard',
          },
          managedResources: [],
          changes: [],
          deployments: [],
          deploymentSources: [],
          operations: [],
          teardowns: [],
          ownershipChanges: [],
        }));
      }
      return Promise.resolve(jsonResponse({ entries: [], externalResources: [] }));
    });
    vi.stubGlobal('fetch', fetchMock);

    render(
      <AppRouterContext.Provider value={mockRouter}>
        <Workspace
          scope="project"
          target={{
            id: 'target-1',
            organizationId: 'org-1',
            projectId: 'example-project',
            displayName: 'Sandbox',
            defaultRegion: 'us-central1',
            status: 'healthy',
            diagnostics: [],
          }}
          environment={{
            id: 'env-1',
            organizationId: 'org-1',
            applicationId: 'app-1',
            name: 'default',
            cloudTargetId: 'target-1',
            protectionTier: 'standard',
          }}
          initialExternalResources={[]}
          initialAuditEntries={[]}
          initialLocation={{ tab: 'apis' }}
        />
      </AppRouterContext.Provider>,
    );

    expect(screen.getByText('Enabled APIs')).toBeTruthy();
    expect(await screen.findByText('Cloud Run Admin API')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Filter enabled APIs'), { target: { value: 'serviceusage' } });
    await waitFor(() => {
      expect(screen.queryByText('Cloud Run Admin API')).toBeNull();
      expect(screen.getByText('Service Usage API')).toBeTruthy();
    });
  });
});
