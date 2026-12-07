// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AppRouterContext, type AppRouterInstance,
} from '../apps/web/node_modules/next/dist/shared/lib/app-router-context.shared-runtime';
import { installConflict } from '../packages/core/src';
import { Workspace } from '../apps/web/src/components/workspace/workspace';
import { DangerZone } from '../apps/web/src/components/workspace/danger-zone';
import { WorkspaceProvider } from '../apps/web/src/components/workspace/workspace-context';

const mockRouter: AppRouterInstance = {
  back: vi.fn(),
  forward: vi.fn(),
  refresh: vi.fn(),
  push: vi.fn(),
  replace: vi.fn(),
  prefetch: vi.fn(),
  bfcacheId: 'test-bfcache',
};

const target = {
  id: '99999999-9999-4999-8999-999999999999',
  organizationId: 'org-1',
  projectId: 'soldeck-sandbox',
  displayName: 'Sandbox',
  defaultRegion: 'us-central1',
  status: 'healthy' as const,
  diagnostics: [],
};

const environment = {
  id: 'env-1',
  organizationId: 'org-1',
  applicationId: 'app-1',
  name: 'default',
  cloudTargetId: target.id,
  protectionTier: 'standard' as const,
};

function stubWorkspaceFetch(options: {
  reconnectResponse?: () => Response;
  onPost?: (url: string) => void;
  environment?: typeof environment;
} = {}) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (method === 'POST') options.onPost?.(url);

    if (url === '/api/auth/session') {
      return Response.json({ authenticated: true });
    }
    if (url === `/api/cloud-targets/${target.id}/reconnect` && method === 'POST') {
      return options.reconnectResponse
        ? options.reconnectResponse()
        : Response.json({ ...target, status: 'verifying' }, { status: 200 });
    }
    if (url.includes(`/api/environments/${environment.id}`)) {
      return Response.json({
        environment: options.environment ?? environment,
        managedResources: [],
        changes: [],
        deployments: [],
        deploymentSources: [],
        operations: [],
        teardowns: [],
        ownershipChanges: [],
      });
    }
    if (url.includes('/drift-review-items')) {
      return Response.json({ items: [], nextCursor: null, latestComparison: null });
    }
    if (url.includes('/api/activity')) {
      return Response.json({ events: [], nextCursor: null });
    }
    if (url.includes('/iam')) {
      return Response.json({
        cloudTargetId: target.id,
        projectId: target.projectId,
        executionPrincipal: 'sa',
        catalogVersion: 1,
        onboardingRequired: true,
        capabilities: { status: 'unavailable', data: null, stale: true, observedAt: null },
        apis: { status: 'unavailable', data: null, stale: true, observedAt: null },
        policy: { status: 'unavailable', data: null, stale: true, observedAt: null },
        serviceAccounts: { status: 'unavailable', data: null, stale: true, observedAt: null },
        viewer: { directBindings: [], caveat: '' },
        protectedEnvironments: [],
        warnings: [],
        observedAt: null,
        attemptedAt: null,
        nextCheckAt: null,
      });
    }
    return Response.json({ entries: [], externalResources: [], audits: [] });
  }));
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Workspace disconnected banner reconnect', () => {
  it('calls POST /api/cloud-targets/{id}/reconnect after ConfirmDialog and refreshes in place without leaving the workspace', async () => {
    const postUrls: string[] = [];
    stubWorkspaceFetch({
      onPost: url => postUrls.push(url),
    });

    render(
      <AppRouterContext.Provider value={mockRouter}>
        <Workspace
          target={target}
          environment={environment}
          initialExternalResources={[]}
          initialAuditEntries={[]}
          disconnected
        />
      </AppRouterContext.Provider>,
    );

    const reconnectButton = await screen.findByRole('button', { name: 'Reconnect' });
    await waitFor(() => {
      expect((reconnectButton as HTMLButtonElement).disabled).toBe(false);
    });

    fireEvent.click(reconnectButton);

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Reconnect soldeck-sandbox?')).toBeTruthy();
    expect(within(dialog).getByText('Its environments and history come back, and Soldeck checks the connection.')).toBeTruthy();

    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Reconnect' }));
    });

    await waitFor(() => {
      expect(postUrls).toContain(`/api/cloud-targets/${target.id}/reconnect`);
    });
    expect(postUrls).not.toContain('/api/cloud-targets');
    expect(mockRouter.refresh).toHaveBeenCalledTimes(1);
    expect(mockRouter.push).not.toHaveBeenCalled();
    expect(mockRouter.replace).not.toHaveBeenCalled();
  });

  it('displays the server 409 error inside the confirmation dialog', async () => {
    stubWorkspaceFetch({
      reconnectResponse: () => Response.json(
        { error: 'This GCP project is already connected as a separate project record. Disconnect that one first.' },
        { status: 409 },
      ),
    });

    render(
      <AppRouterContext.Provider value={mockRouter}>
        <Workspace
          target={target}
          environment={environment}
          initialExternalResources={[]}
          initialAuditEntries={[]}
          disconnected
        />
      </AppRouterContext.Provider>,
    );

    const reconnectButton = await screen.findByRole('button', { name: 'Reconnect' });
    await waitFor(() => {
      expect((reconnectButton as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(reconnectButton);

    const dialog = await screen.findByRole('dialog');
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Reconnect' }));
    });

    expect(await within(dialog).findByRole('alert')).toBeTruthy();
    expect(within(dialog).getByText('This GCP project is already connected as a separate project record. Disconnect that one first.')).toBeTruthy();
    expect(mockRouter.refresh).not.toHaveBeenCalled();
  });

  it('offers Reconnect to everyone: Soldeck has no roles and reconnecting changes nothing in Google Cloud', async () => {
    stubWorkspaceFetch();

    render(
      <AppRouterContext.Provider value={mockRouter}>
        <Workspace
          target={target}
          environment={environment}
          initialExternalResources={[]}
          initialAuditEntries={[]}
          disconnected
        />
      </AppRouterContext.Provider>,
    );

    const reconnectButton = await screen.findByRole('button', { name: 'Reconnect' }) as HTMLButtonElement;
    expect(reconnectButton.disabled).toBe(false);
    expect(screen.queryByText(/Only operators and administrators/)).toBeNull();
  });

  it('explains in the Disconnect dialog that environments and history are kept and can be reconnected from Projects', async () => {
    stubWorkspaceFetch();

    render(
      <AppRouterContext.Provider value={mockRouter}>
        <WorkspaceProvider
          target={target}
          environment={environment}
          initialExternalResources={[]}
          initialAuditEntries={[]}
        >
          <DangerZone scope="project" disconnected={false} />
        </WorkspaceProvider>
      </AppRouterContext.Provider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Disconnect project' }).getAttribute('aria-disabled')).not.toBe('true');
    });
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect project' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/Environments and history are kept, and you can reconnect this project from Projects/i)).toBeTruthy();
  });
});

describe('Copied-database banner (round 14, moved in round 15)', () => {
  it('links to the install-wide Settings page, where the take-over lives', async () => {
    const copied = { ...environment, installConflict: installConflict('copied_database', 'abcdef01-2345-4678-9abc-def012345678') };
    stubWorkspaceFetch({ environment: copied });

    render(
      <AppRouterContext.Provider value={mockRouter}>
        <Workspace target={target} environment={copied} initialExternalResources={[]} initialAuditEntries={[]} />
      </AppRouterContext.Provider>,
    );

    expect(await screen.findByText("From a copy of another Soldeck install's database")).toBeTruthy();
    const link = screen.getByRole('link', { name: 'Settings, under Install' });
    expect(link.getAttribute('href')).toBe('/settings#install');
    expect(screen.getByText(/make Soldeck forget this environment/)).toBeTruthy();
  });
});
