// @vitest-environment jsdom
/**
 * UI for the database delete safeguard: the delete dialog asks for the typed name and an explicit
 * backup choice, teardown asks for the choice when the environment has databases, and the
 * "Backups of deleted databases" list shows each kept backup with a Delete.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AppRouterContext, type AppRouterInstance,
} from '../apps/web/node_modules/next/dist/shared/lib/app-router-context.shared-runtime';
import type { WorkspaceResource } from '../apps/web/src/components/workspace/model';

const { useWorkspaceMock } = vi.hoisted(() => ({ useWorkspaceMock: vi.fn() }));
vi.mock('@/components/workspace/workspace-context', () => ({ useWorkspace: useWorkspaceMock }));
vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({ useWorkspace: useWorkspaceMock }));

import { RemoveResourceDialog } from '../apps/web/src/components/workspace/remove-resource-dialog';
import { DangerZone } from '../apps/web/src/components/workspace/danger-zone';
import {
  DeletedDatabaseBackups, formatBackupSize, type DeletedDatabaseBackup,
} from '../apps/web/src/components/workspace/deleted-database-backups';
import { ProjectAccessProvider, resetProjectAccessCache } from '../apps/web/src/components/project-access';
import { accessAnswer, allBut, deniedReason, gatedReason } from './project-access-fixtures';

afterEach(() => {
  cleanup();
  resetProjectAccessCache();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const router: AppRouterInstance = {
  back: vi.fn(), forward: vi.fn(), refresh: vi.fn(), push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), bfcacheId: 'test',
};

const database: WorkspaceResource = {
  key: 'managed:22222222-2222-4222-8222-222222222222',
  id: '22222222-2222-4222-8222-222222222222',
  kind: 'database',
  origin: 'managed',
  name: 'orders-db',
  region: 'us-central1',
  status: 'active',
  statusLabel: 'Active',
  tone: 'success',
  provisioned: true,
  busy: false,
  consoleUrl: null,
  lastError: null,
  updatedAt: '2026-12-02T12:00:00.000Z',
};

describe('deleting a database', () => {
  function renderDialog() {
    const removeResource = vi.fn().mockResolvedValue(undefined);
    const askRemove = vi.fn();
    useWorkspaceMock.mockReturnValue({
      removing: database, askRemove, removeResource, protectedEnvironment: false,
      environment: { id: 'env-1', name: 'staging', protectionTier: 'standard' },
      target: { id: 't-1', projectId: 'example-project' }, locked: false, lockReason: null,
    });
    render(<RemoveResourceDialog />);
    return { removeResource, askRemove };
  }

  it('warns that backups go with the instance, needs the typed name, and sends the default 30 day final backup', async () => {
    const { removeResource, askRemove } = renderDialog();
    expect(screen.getByText(/and so are its backups, also those taken from Soldeck, unless you keep them below/i)).toBeTruthy();
    const finalBackup = screen.getByRole<HTMLInputElement>('radio', { name: /Keep a final backup/ });
    expect(finalBackup.checked).toBe(true);
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Keep it for' }).value).toBe('30');
    expect(screen.getByText(/roughly \$0\.08 per GB of data per month/)).toBeTruthy();
    expect(screen.getByText(/Backups of deleted databases/)).toBeTruthy();

    const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'Delete database' });
    const name = screen.getByRole('textbox', { name: /to confirm/ });
    fireEvent.change(name, { target: { value: 'Orders-db' } });
    expect(submit.disabled).toBe(true);
    fireEvent.change(name, { target: { value: 'orders-db' } });
    expect(submit.disabled).toBe(false);

    await act(async () => { fireEvent.click(submit); });
    expect(removeResource).toHaveBeenCalledWith(database, 'orders-db',
      { mode: 'final_backup', retentionDays: 30, keepExistingBackups: false }, false);
    expect(askRemove).toHaveBeenCalledWith(null);
  });

  it('says the deletion waits for you in an environment that reviews changes to resources', () => {
    renderDialog();
    expect(screen.queryByTestId('remove-waits-for-review')).toBeNull();
    cleanup();
    useWorkspaceMock.mockReturnValue({
      removing: database, askRemove: vi.fn(), removeResource: vi.fn(), protectedEnvironment: false,
      environment: { id: 'env-1', name: 'staging', protectionTier: 'standard', reviewChanges: true },
      target: { id: 't-1', projectId: 'example-project' }, locked: false, lockReason: null,
    });
    render(<RemoveResourceDialog />);
    expect(screen.getByTestId('remove-waits-for-review').textContent).toMatch(/reviews changes to resources, so the deletion waits for you/);
  });

  it('blocks an invalid number of days and sends the chosen days and keep-existing option', async () => {
    const { removeResource } = renderDialog();
    fireEvent.change(screen.getByRole('textbox', { name: /to confirm/ }), { target: { value: 'orders-db' } });
    const days = screen.getByRole('textbox', { name: 'Keep it for' });
    const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'Delete database' });
    for (const value of ['0', '366', '7.5', '']) {
      fireEvent.change(days, { target: { value } });
      expect(submit.disabled).toBe(true);
    }
    expect(screen.getByText('Enter a whole number of days between 1 and 365.')).toBeTruthy();
    fireEvent.change(days, { target: { value: '7' } });
    fireEvent.click(screen.getByRole('checkbox', { name: /Also keep the existing automated and on-demand backups/ }));
    expect(submit.disabled).toBe(false);
    await act(async () => { fireEvent.click(submit); });
    expect(removeResource).toHaveBeenCalledWith(database, 'orders-db',
      { mode: 'final_backup', retentionDays: 7, keepExistingBackups: true }, false);
  });

  it('sends an explicit no-backup choice when the user picks it', async () => {
    const { removeResource } = renderDialog();
    fireEvent.click(screen.getByRole('radio', { name: /Delete without a final backup/ }));
    expect(screen.queryByRole('textbox', { name: 'Keep it for' })).toBeNull();
    fireEvent.change(screen.getByRole('textbox', { name: /to confirm/ }), { target: { value: 'orders-db' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete database' })); });
    expect(removeResource).toHaveBeenCalledWith(database, 'orders-db', { mode: 'none' }, false);
  });

  const protectedDatabase: WorkspaceResource = {
    ...database,
    managed: { appliedSpec: { deletionProtection: true } } as unknown as WorkspaceResource['managed'],
  };

  it('asks for one named checkbox when deletion protection is on, and sends the confirmation', async () => {
    const removeResource = vi.fn().mockResolvedValue(undefined);
    useWorkspaceMock.mockReturnValue({
      removing: protectedDatabase, askRemove: vi.fn(), removeResource, protectedEnvironment: false,
      environment: { id: 'env-1', name: 'staging', protectionTier: 'standard' },
      target: { id: 't-1', projectId: 'example-project' }, locked: false, lockReason: null,
    });
    render(<RemoveResourceDialog />);
    fireEvent.change(screen.getByRole('textbox', { name: /to confirm/ }), { target: { value: 'orders-db' } });
    const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'Delete database' });
    expect(submit.disabled).toBe(true);
    const turnOff = screen.getByRole('checkbox', { name: 'Database orders-db has deletion protection on. Turn it off and delete orders-db.' });
    fireEvent.click(turnOff);
    expect(submit.disabled).toBe(false);
    await act(async () => { fireEvent.click(submit); });
    expect(removeResource).toHaveBeenCalledWith(protectedDatabase, 'orders-db',
      { mode: 'final_backup', retentionDays: 30, keepExistingBackups: false }, true);
  });
});

describe('RemoveResourceDialog for Managed buckets', () => {
  const managedBucket: WorkspaceResource = {
    key: 'managed:11111111-1111-4111-8111-111111111111',
    id: '11111111-1111-4111-8111-111111111111',
    kind: 'bucket',
    origin: 'managed',
    name: 'app-uploads',
    region: 'US',
    status: 'active',
    statusLabel: 'Active',
    tone: 'success',
    provisioned: true,
    busy: false,
    consoleUrl: null,
    lastError: null,
    updatedAt: '2026-12-02T12:00:00.000Z',
  };

  it('shows accurate delete-every-object and soft-delete copy and submits exact bucketNameConfirmation', async () => {
    const removeResource = vi.fn().mockResolvedValue(undefined);
    const askRemove = vi.fn();
    useWorkspaceMock.mockReturnValue({
      removing: managedBucket,
      askRemove,
      removeResource,
      protectedEnvironment: false,
      environment: { id: 'env-1', name: 'staging', protectionTier: 'standard' },
      target: { id: 't-1', projectId: 'example-project' },
      locked: false,
      lockReason: null,
    });

    render(<RemoveResourceDialog />);

    expect(screen.getByText(/deletes every object in a bucket it created, including older versions/i)).toBeTruthy();
    expect(screen.getByText(/If soft delete is on for this bucket, Google Cloud keeps the bucket and its files for its retention time/i)).toBeTruthy();
    expect(screen.queryByText(/Every object stored in the Bucket is permanently deleted/i)).toBeNull();

    const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'Delete bucket' });
    expect(submit.disabled).toBe(true);

    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'app-uploads' } });
    expect(submit.disabled).toBe(false);

    await act(async () => {
      fireEvent.click(submit);
    });

    expect(removeResource).toHaveBeenCalledWith(managedBucket, 'app-uploads');
    expect(askRemove).toHaveBeenCalledWith(null);
  });
});

describe('tearing down an environment with databases', () => {
  it('lists the databases, asks what happens to their data, and passes the choice', async () => {
    const requestTeardown = vi.fn().mockResolvedValue(undefined);
    useWorkspaceMock.mockReturnValue({
      target: { id: 't-1', projectId: 'example-project' },
      environment: { id: 'env-1', name: 'staging', protectionTier: 'standard' },
      environments: [], protectedEnvironment: false, locked: false, lockReason: null,
      managed: [{ id: 'db-1', name: 'orders-db', resourceType: 'database', consoleUrl: null }],
      teardowns: [], requestTeardown, notify: vi.fn(), refresh: vi.fn(),
    });
    // The environment has a database Soldeck created, so the button waits for the account's access answer.
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(accessAnswer({ cloudTargetId: 't-1' }))));
    render(<AppRouterContext.Provider value={router}><DangerZone scope="environment" /></AppRouterContext.Provider>);
    const open = () => screen.getByRole('button', { name: 'Tear down all resources' });
    await waitFor(() => expect(gatedReason(open())).toBeNull());
    fireEvent.click(open());
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/Teardown deletes orders-db/)).toBeTruthy();
    fireEvent.change(within(dialog).getByRole('textbox', { name: /to confirm/ }), { target: { value: 'staging' } });
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Keep it for' }), { target: { value: '400' } });
    const submit = within(dialog).getByRole<HTMLButtonElement>('button', { name: /Tear down/ });
    expect(submit.disabled).toBe(true);
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Keep it for' }), { target: { value: '45' } });
    expect(submit.disabled).toBe(false);
    await act(async () => { fireEvent.click(submit); });
    expect(requestTeardown).toHaveBeenCalledWith({ mode: 'final_backup', retentionDays: 45, keepExistingBackups: false }, []);
  });

  it('asks for a named checkbox per database with deletion protection on and sends their names', async () => {
    const requestTeardown = vi.fn().mockResolvedValue(undefined);
    useWorkspaceMock.mockReturnValue({
      target: { id: 't-1', projectId: 'example-project' },
      environment: { id: 'env-1', name: 'staging', protectionTier: 'standard' },
      environments: [], protectedEnvironment: false, locked: false, lockReason: null,
      managed: [{ id: 'db-1', name: 'orders-db', resourceType: 'database', consoleUrl: null, appliedSpec: { deletionProtection: true } }],
      teardowns: [], requestTeardown, notify: vi.fn(), refresh: vi.fn(),
    });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(accessAnswer({ cloudTargetId: 't-1' }))));
    render(<AppRouterContext.Provider value={router}><DangerZone scope="environment" /></AppRouterContext.Provider>);
    const open = () => screen.getByRole('button', { name: 'Tear down all resources' });
    await waitFor(() => expect(gatedReason(open())).toBeNull());
    fireEvent.click(open());
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByRole('textbox', { name: /to confirm/ }), { target: { value: 'staging' } });
    const submit = within(dialog).getByRole<HTMLButtonElement>('button', { name: /Tear down/ });
    expect(submit.disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole('checkbox', {
      name: 'Database orders-db has deletion protection on. Turn it off and delete orders-db with this teardown.',
    }));
    expect(submit.disabled).toBe(false);
    await act(async () => { fireEvent.click(submit); });
    expect(requestTeardown).toHaveBeenCalledWith({ mode: 'final_backup', retentionDays: 30, keepExistingBackups: false }, ['orders-db']);
  });
});

describe('teardown and the private service connection (compute.networks.removePeering)', () => {
  const permission = 'compute.networks.removePeering';

  function renderTeardown(managed: { id: string; name: string; resourceType: string; adoption?: unknown }[], granted?: string[]) {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(accessAnswer({ cloudTargetId: 't-1', granted }))));
    useWorkspaceMock.mockReturnValue({
      target: { id: 't-1', projectId: 'example-project', displayName: 'Project' },
      environment: { id: 'env-1', name: 'staging', protectionTier: 'standard' },
      environments: [], protectedEnvironment: false, locked: false, lockReason: null,
      managed: managed.map(resource => ({ consoleUrl: null, ...resource })),
      teardowns: [], requestTeardown: vi.fn(), notify: vi.fn(), refresh: vi.fn(),
    });
    render(<AppRouterContext.Provider value={router}><DangerZone scope="environment" /></AppRouterContext.Provider>);
    return () => screen.getByRole('button', { name: 'Tear down all resources' });
  }

  const createdDatabase = { id: 'db-1', name: 'orders-db', resourceType: 'database' };

  it('blocks teardown of an environment with a database Soldeck created when the account lacks it', async () => {
    const button = renderTeardown([createdDatabase], allBut(permission));
    await waitFor(() => expect(gatedReason(button())).toBe(deniedReason(permission)));
    expect(button().getAttribute('aria-disabled') === 'true' || (button() as HTMLButtonElement).disabled).toBe(true);
    expect(document.body.textContent).toContain(deniedReason(permission));
    fireEvent.click(button());
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('allows it when the account has the permission', async () => {
    const button = renderTeardown([createdDatabase]);
    await waitFor(() => expect(gatedReason(button())).toBeNull());
    fireEvent.click(button());
    expect(await screen.findByRole('dialog')).toBeTruthy();
  });

  it('does not ask for it when the environment has no database Soldeck created', async () => {
    const button = renderTeardown([
      { id: 'svc-1', name: 'web', resourceType: 'service' },
      { id: 'db-2', name: 'legacy-db', resourceType: 'database', adoption: { adoptedAt: '2026-12-01T00:00:00Z' } },
    ], allBut(permission));
    // Give the access answer time to arrive: the button must stay free.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(gatedReason(button())).toBeNull();
    fireEvent.click(button());
    expect(await screen.findByRole('dialog')).toBeTruthy();
  });
});

describe('Backups of deleted databases', () => {
  const backup: DeletedDatabaseBackup = {
    id: '1764900000000', name: 'projects/example-project/backups/1764900000000', instanceName: 'old-db',
    type: 'FINAL', state: 'SUCCESSFUL', takenAt: '2026-12-01T10:00:00Z', expiresAt: '2026-12-31T10:00:00Z',
    instanceDeletedAt: '2026-12-01T10:05:00Z', sizeBytes: 3 * 1024 * 1024, description: null,
    databaseVersion: 'POSTGRES_16', location: 'us-central1',
    restoreCommand: 'gcloud sql backups restore projects/example-project/backups/1764900000000 --restore-instance=NEW_INSTANCE_NAME --project=example-project',
  };

  function stubFetch(backups: DeletedDatabaseBackup[], granted?: string[]) {
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      if (String(input).includes('/access')) return Response.json(accessAnswer({ cloudTargetId: 't-1', granted }));
      if ((init?.method ?? 'GET') === 'DELETE') return Response.json({ deleted: true }, { status: 202 });
      return Response.json({ cloudTargetId: 't-1', projectId: 'example-project', backups });
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  function renderBackups(props: { hideWhenEmpty?: boolean } = {}) {
    return render(
      <ProjectAccessProvider cloudTargetId="t-1" project="Project">
        <DeletedDatabaseBackups targetId="t-1" {...props} />
      </ProjectAccessProvider>,
    );
  }

  it('shows each backup with its size, expiry and restore command, and no restore button', async () => {
    stubFetch([backup], allBut('cloudsql.backupRuns.delete'));
    renderBackups();
    const row = await screen.findByText('old-db');
    const item = row.closest('li')!;
    expect(within(item).getByText(/Final backup/)).toBeTruthy();
    expect(within(item).getByText(/3\.0 MB/)).toBeTruthy();
    expect(within(item).getByText(/Expires/)).toBeTruthy();
    expect(within(item).getByText(backup.restoreCommand)).toBeTruthy();
    expect(within(item).queryByRole('button', { name: /restore/i })).toBeNull();
    // Without cloudsql.backupRuns.delete, Delete is visible but blocked with the exact reason.
    const remove = within(item).getByRole('button', { name: 'Delete' });
    await waitFor(() => expect(gatedReason(remove)).toBe(deniedReason('cloudsql.backupRuns.delete')));
    expect(remove.getAttribute('aria-disabled')).toBe('true');
    expect(formatBackupSize(null)).toBeNull();
    expect(formatBackupSize(512)).toBe('512 bytes');
  });

  it('shows an empty state', async () => {
    stubFetch([]);
    renderBackups();
    expect(await screen.findByText('There are no backups of deleted databases in this project.')).toBeTruthy();
  });

  it('lets an account with the permission delete one after typing the deleted instance name', async () => {
    const fetchMock = stubFetch([backup]);
    renderBackups();
    await waitFor(async () => expect((await screen.findByRole('button', { name: 'Delete' })).getAttribute('aria-disabled')).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/may be the last copy of its data/)).toBeTruthy();
    const submit = within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Delete backup' });
    expect(submit.disabled).toBe(true);
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'old-db' } });
    expect(submit.disabled).toBe(false);
    await act(async () => { fireEvent.click(submit); });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/api/cloud-targets/t-1/deleted-database-backups/1764900000000',
      expect.objectContaining({ method: 'DELETE', body: JSON.stringify({ instanceNameConfirmation: 'old-db' }) })));
    // Cloud SQL removes the backup in the background, so the row goes at once instead of waiting for a re-read.
    await waitFor(() => expect(screen.queryByText('old-db')).toBeNull());
  });

  it('stays out of the combined resource list until there is a kept backup', async () => {
    stubFetch([]);
    const { container } = renderBackups({ hideWhenEmpty: true });
    await act(async () => { await Promise.resolve(); });
    expect(container.textContent).toBe('');
    cleanup();
    stubFetch([backup]);
    renderBackups({ hideWhenEmpty: true });
    expect(await screen.findByText('old-db')).toBeTruthy();
  });
});
