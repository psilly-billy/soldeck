// @vitest-environment jsdom
/**
 * The Secret detail page (`/secrets/{origin}/{id}`): skeleton and tab order, one overview without
 * a duplicated version list, Rotate with every rule of the Rotate sheet, `?action=rotate`, and
 * the Settings gates of the Resources tab row menu.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { WorkspaceValue } from '../apps/web/src/components/workspace/workspace-context';
import { ENV_ID, PROJECT, makeSecretResource, makeWorkspace, stubBrowserApis } from './detail-workspace-fixtures';
import { resetProjectAccessCache } from '../apps/web/src/components/project-access';

const workspaceState: { current: WorkspaceValue } = { current: null as unknown as WorkspaceValue };

vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({
  useWorkspace: () => workspaceState.current,
}));
// `next` is installed under apps/web only, so its module is mocked by path.
vi.mock('../apps/web/node_modules/next/navigation.js', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), back: vi.fn(), prefetch: vi.fn() }),
}));

import { SecretDetailView, resolveSecretTab, secretVersionState } from '../apps/web/src/components/secrets/secret-detail';
import type { WorkspaceResource } from '../apps/web/src/components/workspace/model';
import type { ManagedResource } from '../packages/core/src';

const WEB_API = { id: 'svc-web', name: 'web-api', resourceType: 'service' } as ManagedResource;

const OTHER_ENV = '44444444-4444-4444-8444-444444444444';

function tabLabels() {
  return within(screen.getByRole('tablist')).getAllByRole('tab').map(tab => tab.textContent);
}

function stubObserve() {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/observe')) {
      return Response.json({
        ownership: 'managed',
        resourceType: 'secret',
        nativeName: 'api-key',
        region: 'global',
        liveStatus: 'ENABLED',
        observedAt: '2026-11-27T12:00:00.000Z',
        consoleUrl: 'https://console.cloud.google.com/security/secret-manager/secret/api-key',
        revisionsOrExecutions: [
          { id: 'v3', label: 'version-3', status: 'ENABLED', createdAt: '2026-11-27T10:00:00.000Z' },
          { id: 'v2', label: 'version-2', status: 'DISABLED', createdAt: '2026-11-26T10:00:00.000Z' },
        ],
        logs: [{ timestamp: '2026-11-27T11:00:00.000Z', severity: 'NOTICE', message: 'AddSecretVersion by deploy@example.iam' }],
      });
    }
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function renderPage(resource: WorkspaceResource, options: {
  workspace?: Partial<WorkspaceValue>;
  environment?: { id: string; name: string } | null;
  contextEnvironmentId?: string | null;
  disconnected?: boolean;
  initialTab?: string | null;
  initialAction?: string | null;
} = {}) {
  workspaceState.current = makeWorkspace({ resources: [resource], ...options.workspace });
  const element = () => (
    <SecretDetailView
      seed={{ origin: resource.origin, id: resource.id, managed: resource.managed, external: null }}
      project={PROJECT}
      environment={options.environment === undefined ? { id: ENV_ID, name: 'prod' } : options.environment}
      contextEnvironmentId={options.contextEnvironmentId ?? null}
      disconnected={options.disconnected ?? false}
      initialTab={options.initialTab ?? null}
      initialAction={options.initialAction ?? null}
    />
  );
  const view = render(element());
  return { ...view, rerenderWith: (workspace: Partial<WorkspaceValue>) => {
    workspaceState.current = makeWorkspace({ resources: [resource], ...options.workspace, ...workspace });
    view.rerender(element());
  } };
}

beforeEach(() => {
  stubBrowserApis();
  window.history.replaceState(null, '', '/secrets/managed/sec-1');
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  resetProjectAccessCache();
});

/** The button once the Google account check has answered (it is disabled with "Checking…" until then). */
async function enabledButton(name: string | RegExp): Promise<HTMLButtonElement> {
  await waitFor(() => expect((screen.getByRole('button', { name }) as HTMLButtonElement).disabled).toBe(false));
  return screen.getByRole('button', { name }) as HTMLButtonElement;
}

describe('Secret detail page skeleton', () => {
  test('renders Overview, Versions and Settings with Rotate as the one primary action', async () => {
    stubObserve();
    renderPage(makeSecretResource('sec-1', 'api-key'));
    expect(tabLabels()[0]).toBe('Overview');
    expect(tabLabels().map(label => label?.replace(/\d+$/, ''))).toEqual(['Overview', 'Versions', 'Settings']);
    expect(screen.getByRole('heading', { level: 1, name: 'api-key' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Rotate api-key' }).hasAttribute('data-primary-action')).toBe(true);
    expect(screen.getAllByRole('button', { name: /^Refresh/ })).toHaveLength(1);
    const crumbs = within(screen.getByRole('navigation', { name: 'Breadcrumb' }));
    expect(crumbs.getByRole('link', { name: 'prod' }).getAttribute('href'))
      .toBe(`/projects/${PROJECT.id}/environments/${ENV_ID}?tab=resources&kind=secret`);
    await waitFor(() => expect(screen.getByRole('tab', { name: /Versions/ }).textContent).toBe('Versions2'));
  });

  test('shows the variable name each bound workload reads: the chosen one, or the default', async () => {
    stubObserve();
    renderPage(makeSecretResource('sec-1', 'api-key', 'managed', {}, { variables: { 'web-api': 'APP_KEY' } }));
    expect(screen.getByText('Environment variable').nextSibling?.textContent).toBe('APP_KEY');
    expect(screen.getByText(/^Injected as/).textContent).toMatch(/^Injected as APP_KEY\. /);
    cleanup();
    renderPage(makeSecretResource('sec-1', 'api-key', 'managed', {}, { boundWorkloads: ['web-api', 'migrate'], variables: { 'web-api': 'APP_KEY' } }));
    expect(screen.getByText('Environment variable').nextSibling?.textContent).toBe('Differs per workload');
    expect(screen.getByText(/^Injected as/).textContent).toMatch(/^Injected as API_KEY on migrate, APP_KEY on web-api\. /);
    await waitFor(() => expect(screen.getByRole('tab', { name: /Versions/ })).toBeTruthy());
  });

  test('a Secret with no value reads "Needs value" and offers "Set value" instead of "Rotate"', async () => {
    stubObserve();
    const rotate = vi.fn();
    const empty = makeSecretResource('sec-1', 'api-key', 'managed', {}, { version: undefined, hasValue: false });
    renderPage(empty, { workspace: { rotate } });
    const header = within(screen.getByRole('banner'));
    const badge = header.getByText('Needs value');
    expect(badge.getAttribute('title')).toMatch(/first value/);
    expect(header.queryByText('Healthy')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Rotate api-key' })).toBeNull();
    fireEvent.click(await enabledButton('Set value api-key'));
    expect(rotate).toHaveBeenCalledWith(empty);
    expect(screen.getByText(/Set a value to mount it/)).toBeTruthy();
    await waitFor(() => expect(screen.getByRole('tab', { name: /Versions/ })).toBeTruthy());
  });

  test('a binding to a removed Service reads "(removed)" and Remove binding opens the Edit sheet with it unticked', async () => {
    stubObserve();
    const openForm = vi.fn();
    const secret = makeSecretResource('sec-1', 'api-key', 'managed', {}, { version: '3' }, { version: '3', hasValue: true });
    renderPage(secret, { workspace: { managed: [], openForm } });
    expect(screen.getByText('web-api (removed)')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Remove binding to web-api from api-key' }));
    expect(openForm).toHaveBeenCalledWith('secret', secret, { unbind: ['web-api'] });
  });

  test('Remove binding is disabled with the reason while changes are paused', () => {
    stubObserve();
    const secret = makeSecretResource('sec-1', 'api-key', 'managed', {}, { version: '3' }, { version: '3', hasValue: true });
    const lockReason = 'A change to your GCP resources is waiting for your approval.';
    renderPage(secret, { workspace: { managed: [], locked: true, lockReason } });
    const button = screen.getByRole('button', { name: 'Remove binding to web-api from api-key' });
    expect(button.hasAttribute('disabled') || button.getAttribute('aria-disabled') === 'true').toBe(true);
    expect(button.closest('[data-gated]')?.getAttribute('title')).toBe(lockReason);
  });

  test('Overview says when the newest value reaches the workloads: with the change in progress, or with the next one', () => {
    stubObserve();
    const view = renderPage(makeSecretResource('sec-1', 'api-key', 'managed', { busy: true }, { version: '3' }, { version: '2', hasValue: true }), {
      workspace: { managed: [WEB_API] },
    });
    expect(screen.getByText(/once the pending change is applied/)).toBeTruthy();
    view.unmount();
    // Not busy: the change that carried the value was discarded, so no change is pending.
    renderPage(makeSecretResource('sec-1', 'api-key', 'managed', {}, { version: '3' }, { version: '2', hasValue: true }), {
      workspace: { managed: [WEB_API] },
    });
    expect(screen.queryByText(/once the pending change is applied/)).toBeNull();
    expect(screen.getByText(/with the next change of this Secret/)).toBeTruthy();
  });

  test('Overview shows metadata and the pending-apply state; the version list lives only on Versions', async () => {
    stubObserve();
    renderPage(makeSecretResource('sec-1', 'api-key', 'managed', {}, { version: '3' }, { version: '2', hasValue: true }), {
      workspace: { managed: [WEB_API] },
    });
    expect(screen.getByText('Environment variable').nextSibling?.textContent).toBe('API_KEY');
    expect(screen.getByText('web-api')).toBeTruthy();
    expect(screen.queryByText(/\(removed\)/)).toBeNull();
    expect(screen.getByText('Current version').nextSibling?.textContent).toBe('3');
    expect(screen.getByText('Version in use').nextSibling?.textContent).toBe('2');
    expect(screen.getByText('Pending apply')).toBeTruthy();
    await waitFor(() => expect(screen.getByRole('tab', { name: /Versions/ }).textContent).toBe('Versions2'));
    expect(screen.queryByText('version-2')).toBeNull();

    fireEvent.click(screen.getByRole('tab', { name: /Versions/ }));
    expect(screen.getByText('version-3')).toBeTruthy();
    expect(screen.getByText('version-2')).toBeTruthy();
    expect(screen.getAllByText('version-3')).toHaveLength(1);
  });

  test('secretVersionState matches the row: no pending apply once workloads run the current version', () => {
    expect(secretVersionState(makeSecretResource('s', 'a', 'managed', {}, { version: '3' }, { version: '3', hasValue: true }))?.pendingApply).toBe(false);
    expect(secretVersionState(makeSecretResource('s', 'a', 'managed', {}, { version: '3' }, null))?.pendingApply).toBe(true);
    expect(secretVersionState(makeSecretResource('s', 'a', 'managed', {}, { version: undefined, hasValue: false }, null))).toMatchObject({ hasValue: false, pendingApply: false });
    expect(secretVersionState(makeSecretResource('s', 'a', 'external'))).toBeNull();
  });

  test('?tab= deep links; old Logs & Metrics ids open Versions', async () => {
    stubObserve();
    renderPage(makeSecretResource('sec-1', 'api-key'), { initialTab: 'logs' });
    expect(screen.queryByRole('tab', { name: 'Logs & Metrics' })).toBeNull();
    expect(screen.getByRole('tab', { name: /Versions/ }).getAttribute('aria-selected')).toBe('true');
    expect(await screen.findByText('version-3')).toBeTruthy();
    expect(resolveSecretTab('versions')).toBe('versions');
    expect(resolveSecretTab('observability')).toBe('versions');
    expect(resolveSecretTab('logs')).toBe('versions');
    expect(resolveSecretTab('backups')).toBe('overview');
  });

  test('a Secret that exists only in GCP has no environment crumb and no Soldeck settings', async () => {
    stubObserve();
    renderPage(makeSecretResource('sec-x', 'legacy-token', 'external'), { environment: null, contextEnvironmentId: OTHER_ENV });
    const crumbs = within(screen.getByRole('navigation', { name: 'Breadcrumb' }));
    expect(crumbs.getAllByRole('link').map(link => link.textContent)).toEqual(['Projects', PROJECT.projectId]);
    expect(crumbs.getByRole('link', { name: PROJECT.projectId }).getAttribute('href'))
      .toBe(`/projects/${PROJECT.id}/environments/${OTHER_ENV}?tab=resources&kind=secret`);
    await screen.findByText('version-3');
    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
    expect(screen.queryByRole('button', { name: /Edit configuration/ })).toBeNull();
    // Not editable here, but it can be deleted from Google Cloud.
    expect(screen.getByRole('heading', { name: 'Delete secret from Google Cloud' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Delete secret/ })).toBeTruthy();
  });

  test('a disconnected project reads nothing and disables Rotate', () => {
    const fetchMock = stubObserve();
    renderPage(makeSecretResource('sec-1', 'api-key'), { disconnected: true, initialAction: 'rotate' });
    expect(screen.getByText('Project disconnected')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Rotate api-key' }) as HTMLButtonElement).disabled).toBe(true);
    expect(workspaceState.current.rotate).not.toHaveBeenCalled();
    // Only the Google account check (what it may do in the project); nothing from Secret Manager.
    expect(fetchMock.mock.calls.map(([input]) => String(input)).filter(url => url !== `/api/cloud-targets/${PROJECT.id}/access`)).toEqual([]);
  });
});

describe('Rotate', () => {
  test('Rotate opens the workspace Rotate sheet; ?action=rotate opens it on arrival and is spent', async () => {
    stubObserve();
    window.history.replaceState(null, '', '/secrets/managed/sec-1?action=rotate&tab=versions');
    const secret = makeSecretResource('sec-1', 'api-key');
    const { rerenderWith } = renderPage(secret, { initialAction: 'rotate', initialTab: 'versions' });
    const rotate = workspaceState.current.rotate as ReturnType<typeof vi.fn>;
    // It opens once the Google account check has answered.
    await waitFor(() => expect(rotate).toHaveBeenCalledTimes(1));
    expect(rotate).toHaveBeenCalledWith(secret);
    expect(window.location.search).toBe('?tab=versions');
    rerenderWith({});
    expect(rotate).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Rotate api-key' }));
    expect(workspaceState.current.rotate).toHaveBeenCalledWith(secret);
    await screen.findByText('version-3');
  });

  test('?action=rotate does nothing while the Secret is not provisioned', () => {
    stubObserve();
    renderPage(makeSecretResource('sec-1', 'api-key', 'managed', { provisioned: false }), { initialAction: 'rotate' });
    expect(workspaceState.current.rotate).not.toHaveBeenCalled();
    expect((screen.getByRole('button', { name: 'Rotate api-key' }) as HTMLButtonElement).disabled).toBe(true);
  });

  test('the Rotate sheet keeps every rule: 64 KiB limit, lock, write path, and no value kept on reopen', async () => {
    stubObserve();
    const managed = makeSecretResource('sec-1', 'api-key');
    const saveResource = vi.fn(async () => {});
    const rotate = vi.fn();
    const { rerenderWith } = renderPage(managed, { workspace: { rotating: managed, saveResource, rotate } });

    const input = await screen.findByLabelText('New value') as HTMLInputElement;
    const submit = screen.getByRole('button', { name: 'Rotate' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.change(input, { target: { value: 'x'.repeat(65537) } });
    expect(submit.disabled).toBe(true);
    expect(screen.getByText('A Secret value can be at most 64 KiB.')).toBeTruthy();
    fireEvent.change(input, { target: { value: 's3cret value ' } });
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    await waitFor(() => expect(saveResource).toHaveBeenCalledWith('secret', { name: 'api-key', boundWorkloads: ['web-api'], value: 's3cret value ' }));
    await waitFor(() => expect(rotate).toHaveBeenCalledWith(null));

    // Opening it again never shows the earlier value.
    rerenderWith({ rotating: null, saveResource, rotate });
    rerenderWith({ rotating: managed, saveResource, rotate });
    await waitFor(() => expect((screen.getByLabelText('New value') as HTMLInputElement).value).toBe(''));

    // A Managed Secret is blocked while the Environment is locked.
    rerenderWith({ rotating: managed, locked: true, lockReason: 'A structural change is in progress.', saveResource, rotate });
    expect(screen.getByText('Changes are paused')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('New value'), { target: { value: 'next' } });
    expect((screen.getByRole('button', { name: 'Rotate' }) as HTMLButtonElement).disabled).toBe(true);
  });

  test('an External Secret rotates through the external_secret_rotate Operation, even while locked', async () => {
    stubObserve();
    const external = makeSecretResource('sec-x', 'legacy-token', 'external');
    const runOperation = vi.fn(async () => ({ id: 'op-r', status: 'queued' } as never));
    renderPage(external, {
      environment: null,
      contextEnvironmentId: ENV_ID,
      workspace: { rotating: external, runOperation, locked: true, lockReason: 'A structural change is in progress.' },
    });
    fireEvent.change(await screen.findByLabelText('New value'), { target: { value: 'tok' } });
    fireEvent.click(screen.getByRole('button', { name: 'Rotate' }));
    await waitFor(() => expect(runOperation).toHaveBeenCalledWith({
      operationType: 'external_secret_rotate', externalResourceId: 'sec-x', secretValue: 'tok',
    }));
  });
});

describe('Deleting a secret Soldeck did not create from its page', () => {
  test('once Google Cloud deleted it, the page is told so it goes back to the Resources tab', async () => {
    const external = makeSecretResource('sec-x', 'legacy-token', 'external');
    const posted: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/external-resources/sec-x/delete')) {
        if (init?.method !== 'POST') {
          return Response.json({
            resource: { id: 'sec-x', resourceType: 'secret', nativeName: 'legacy-token' }, permission: 'secretmanager.secrets.delete',
            warnings: [{ code: 'not_created_by_soldeck', message: "Soldeck didn't create this." }], blocker: null,
          });
        }
        posted.push(JSON.parse(String(init.body)));
        return Response.json({ operation: { id: 'op-1', status: 'queued', result: null } }, { status: 202 });
      }
      if (url.includes('/api/operations/op-1')) return Response.json({ id: 'op-1', status: 'succeeded', result: null });
      return Response.json({ revisionsOrExecutions: [], logs: [] });
    }));
    const afterResourceRemoved = vi.fn();
    renderPage(external, { environment: null, contextEnvironmentId: ENV_ID, workspace: { removing: external, afterResourceRemoved } });
    await screen.findByTestId('external-delete-warnings');
    fireEvent.change(await screen.findByLabelText('Type legacy-token to confirm'), { target: { value: 'legacy-token' } });
    vi.useFakeTimers();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Delete secret' }));
    });
    expect(screen.getByText('Deleting legacy-token…')).toBeTruthy();
    // Accepted is not deleted yet: the page stays until Google finished.
    expect(afterResourceRemoved).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2600);
    });
    expect(afterResourceRemoved).toHaveBeenCalledWith(external);
    expect(posted).toEqual([{ nameConfirmation: 'legacy-token', confirmOverrides: ['not_created_by_soldeck'] }]);
  });
});

describe('Secret Settings', () => {
  test('Edit configuration and Delete follow the row menu rules', async () => {
    stubObserve();
    const openForm = vi.fn();
    const askRemove = vi.fn();
    const secret = makeSecretResource('sec-1', 'api-key');
    renderPage(secret, { workspace: { openForm, askRemove }, initialTab: 'settings' });
    fireEvent.click(await enabledButton(/Edit configuration/));
    expect(openForm).toHaveBeenCalledWith('secret', secret);
    fireEvent.click(screen.getByRole('button', { name: /Delete secret/ }));
    expect(askRemove).toHaveBeenCalledWith(secret);

    cleanup();
    renderPage(makeSecretResource('sec-1', 'api-key', 'managed', { busy: true }), { initialTab: 'settings' });
    expect((screen.getByRole('button', { name: /Edit configuration/ }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: /Delete secret/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getAllByText('A change to this Secret is in progress.').length).toBeGreaterThan(0);
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Settings' })).toBeTruthy());
  });
});
