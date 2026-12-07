// @vitest-environment jsdom
import type { ReactElement } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AppRouterContext, type AppRouterInstance,
} from '../apps/web/node_modules/next/dist/shared/lib/app-router-context.shared-runtime';
import type { DeletedProject, ProjectDeletionPreview } from '../packages/core/src/project-deletion';
import { PROJECT_DELETE_PERMISSION, PROJECT_UNDELETE_PERMISSION } from '../packages/core/src/project-deletion';
import { DeletedProjects, restoreDeadline } from '../apps/web/src/app/deleted-projects';
import { ProjectAccessProvider, resetProjectAccessCache } from '../apps/web/src/components/project-access';
import { SensitiveProvider } from '../apps/web/src/components/sensitive';
import { DeleteProject, unmanagedCountLabel } from '../apps/web/src/components/workspace/delete-project';
import { accessAnswer, allBut, deniedReason, gatedReason, isBlocked } from './project-access-fixtures';

const { pushMock, refreshMock, notifyMock } = vi.hoisted(() => ({ pushMock: vi.fn(), refreshMock: vi.fn(), notifyMock: vi.fn() }));
const router: AppRouterInstance = {
  back: vi.fn(), forward: vi.fn(), refresh: refreshMock, push: pushMock, replace: vi.fn(), prefetch: vi.fn(), bfcacheId: 'test',
};

const PROJECT_ID = 'example-project';
vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({
  useWorkspace: () => ({
    target: {
      id: 'target-1', organizationId: 'org-1', projectId: 'example-project', displayName: 'Project',
      defaultRegion: 'europe-west1', status: 'healthy', diagnostics: [],
    },
    notify: notifyMock,
  }),
}));

const emptyPreview: ProjectDeletionPreview = {
  cloudTargetId: 'target-1', projectId: PROJECT_ID, displayName: 'Project', blockers: [],
  unmanaged: [{ resourceType: 'bucket', count: 2 }, { resourceType: 'schedule', count: 1 }],
  lastSyncedAt: '2026-12-06T10:00:00.000Z', recordsBucket: 'example-project-soldeck-state', restoreDays: 30,
};

function shown(ui: ReactElement, preferences: { hideSensitive?: boolean; hideProjectIds?: boolean } = { hideSensitive: false }) {
  return render(
    <AppRouterContext.Provider value={router}>
      <SensitiveProvider initialPreferences={preferences}>
        <ProjectAccessProvider cloudTargetId="target-1" project="Project">{ui}</ProjectAccessProvider>
      </SensitiveProvider>
    </AppRouterContext.Provider>,
  );
}

interface Stub { preview?: ProjectDeletionPreview; granted?: string[]; onDelete?: (body: unknown) => Response; deleted?: DeletedProject[] }

function stub({ preview = emptyPreview, granted, onDelete, deleted = [] }: Stub = {}) {
  const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/access')) return Response.json(accessAnswer({ granted, projectId: PROJECT_ID }));
    if (url.endsWith('/deletion') && init?.method === 'POST') {
      return onDelete?.(JSON.parse(String(init.body))) ?? Response.json({ project: deleted[0] ?? null });
    }
    if (url.endsWith('/deletion')) return Response.json(preview);
    if (url.endsWith('/api/deleted-projects')) return Response.json({ projects: deleted });
    if (url.endsWith('/deletion/restore') || url.endsWith('/deletion/dismiss')) return Response.json({ project: { id: 'target-1' } });
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

beforeEach(() => {
  pushMock.mockReset();
  refreshMock.mockReset();
  notifyMock.mockReset();
  window.localStorage.clear();
});
afterEach(() => {
  cleanup();
  resetProjectAccessCache();
  vi.unstubAllGlobals();
});

const deleteButton = () => screen.getByRole('button', { name: 'Delete project' });

describe('Delete project in the Danger zone', () => {
  it('says what is deleted, lists what Soldeck did not create, and deletes only after the project ID is typed', async () => {
    let sent: unknown;
    const fetchMock = stub({ onDelete: body => { sent = body; return Response.json({ project: null }); } });
    shown(<DeleteProject disconnected={false} />);
    await waitFor(() => expect(isBlocked(deleteButton())).toBe(false));
    await act(async () => { fireEvent.click(deleteButton()); });

    const dialog = await screen.findByRole('dialog');
    const text = dialog.textContent ?? '';
    expect(text).toContain('The project and everything in it stops working at once.');
    expect(text).toContain("Soldeck's records bucket (example-project-soldeck-state)");
    expect(text).toContain('Google keeps the project for 30 days.');
    expect(text).toContain('The project ID can never be used again, not even by you.');
    expect(text).toContain('still counts against your project quota');
    expect(text).toContain('Billing for the project stops');
    expect(text).toContain('It is not the same as Disconnect project, which changes nothing in Google Cloud.');
    const others = within(dialog).getByRole('list', { name: 'Resources Soldeck did not create' });
    expect([...others.querySelectorAll('li')].map(item => item.textContent)).toEqual(['2 buckets', '1 Cloud Scheduler job']);
    expect(text).toContain('Anything else in the project (virtual machines, networks, other data) is deleted as well.');

    const confirm = within(dialog).getByRole('button', { name: 'Delete project' }) as HTMLButtonElement;
    const input = within(dialog).getByRole('textbox');
    expect(confirm.disabled).toBe(true);
    fireEvent.change(input, { target: { value: 'example-projec' } });
    expect(confirm.disabled).toBe(true);
    fireEvent.change(input, { target: { value: PROJECT_ID } });
    expect(confirm.disabled).toBe(false);
    await act(async () => { fireEvent.click(confirm); });

    expect(sent).toEqual({ confirmProjectId: PROJECT_ID });
    expect(fetchMock).toHaveBeenCalledWith('/api/cloud-targets/target-1/deletion', expect.objectContaining({ method: 'POST' }));
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith('/'));
    expect(notifyMock).toHaveBeenCalledWith(expect.objectContaining({ title: 'Project deleted' }));
  });

  it('is disabled only for the missing Google permission, with the usual sentence', async () => {
    stub({ granted: allBut(PROJECT_DELETE_PERMISSION) });
    shown(<DeleteProject disconnected={false} />);
    await waitFor(() => expect(isBlocked(deleteButton())).toBe(true));
    expect(gatedReason(deleteButton())).toBe(deniedReason(PROJECT_DELETE_PERMISSION));
    fireEvent.click(deleteButton());
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('explains what to remove first, with links, while Soldeck still manages something', async () => {
    stub({
      preview: {
        ...emptyPreview,
        blockers: [
          { kind: 'resources', message: 'Environment dev still has 2 things Soldeck manages.', href: '/projects/target-1/environments/env-1?tab=settings&section=danger', linkLabel: 'Open its Danger zone' },
          { kind: 'work', message: 'A change is still running in this project.', href: '/activity?projectId=target-1', linkLabel: 'Open Activity' },
        ],
      },
    });
    shown(<DeleteProject disconnected={false} />);
    expect(await screen.findByText(/Environment dev still has 2 things Soldeck manages\./)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open its Danger zone' }).getAttribute('href'))
      .toBe('/projects/target-1/environments/env-1?tab=settings&section=danger');
    expect(screen.getByRole('link', { name: 'Open Activity' }).getAttribute('href')).toBe('/activity?projectId=target-1');
    expect(isBlocked(deleteButton())).toBe(true);
    expect(gatedReason(deleteButton())).toBe('Remove what Soldeck manages in this project first.');
  });

  it('closes the dialog and shows what is left when the server refuses because something was added meanwhile', async () => {
    let asked = 0;
    const withBlocker: ProjectDeletionPreview = {
      ...emptyPreview,
      blockers: [{ kind: 'work', message: 'A change is still running in this project.', href: '/activity?projectId=target-1', linkLabel: 'Open Activity' }],
    };
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/access')) return Response.json(accessAnswer({ projectId: PROJECT_ID }));
      if (init?.method === 'POST') {
        return Response.json({ error: 'This project still has things Soldeck manages.', code: 'project_not_empty', blockers: withBlocker.blockers }, { status: 409 });
      }
      // The preview: empty when the page opens and when the dialog opens, then with the blocker.
      return Response.json(++asked <= 2 ? emptyPreview : withBlocker);
    }));
    shown(<DeleteProject disconnected={false} />);
    await waitFor(() => expect(isBlocked(deleteButton())).toBe(false));
    await act(async () => { fireEvent.click(deleteButton()); });
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: PROJECT_ID } });
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Delete project' })); });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(await screen.findByText(/A change is still running in this project\./)).toBeTruthy();
    expect(pushMock).not.toHaveBeenCalled();
  });

  it('is disabled for a disconnected project and does not ask the server about it', async () => {
    const fetchMock = stub();
    shown(<DeleteProject disconnected />);
    await waitFor(() => expect(gatedReason(deleteButton())).toBe('This project is disconnected. Reconnect it first.'));
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/deletion'))).toBe(false);
  });

  it('blurs the project ID when "Also hide project IDs" is on', async () => {
    stub();
    const { container } = shown(<DeleteProject disconnected={false} />, { hideSensitive: true, hideProjectIds: true });
    await waitFor(() => expect(isBlocked(deleteButton())).toBe(false));
    expect(container.querySelectorAll('[data-sensitive-state="hidden"]').length).toBeGreaterThan(0);
    expect(container.querySelector('[data-sensitive-state="shown"]')).toBeNull();
  });

  it('names the kinds in plain words', () => {
    expect(unmanagedCountLabel('service', 1)).toBe('1 Cloud Run service');
    expect(unmanagedCountLabel('database', 3)).toBe('3 Cloud SQL databases');
    expect(unmanagedCountLabel('secret', 2)).toBe('2 secrets');
  });
});

const deletedBase: DeletedProject = {
  id: 'target-1', projectId: PROJECT_ID, displayName: 'Project', status: 'restorable',
  deletedAt: '2026-12-01T10:00:00.000Z', deletedFrom: 'soldeck', deletedBy: 'you@example.com',
  restorableUntil: '2026-12-31T10:00:00.000Z', restoreDisabledReason: null, note: null,
};

describe('Deleted projects on the Projects page', () => {
  it('shows nothing when no project was deleted', () => {
    stub();
    const { container } = shown(<DeletedProjects initial={[]} />);
    expect(container.textContent).toBe('');
  });

  it('lists a deleted project with its restore date and restores it after the plain warning', async () => {
    const fetchMock = stub({ deleted: [deletedBase] });
    shown(<DeletedProjects initial={[deletedBase]} />);
    expect(screen.getByText('Deleted, restorable until 31 December 2026')).toBeTruthy();
    expect(restoreDeadline('2026-12-31T10:00:00.000Z')).toBe('31 December 2026');
    expect(screen.getByRole('link', { name: `History of ${PROJECT_ID}` }).getAttribute('href')).toBe('/activity?projectId=target-1');
    // Not removable while Google still keeps it.
    expect(screen.queryByRole('button', { name: /Remove .* from the list/ })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: `Restore ${PROJECT_ID}` }));
    const dialog = await screen.findByRole('dialog');
    const text = dialog.textContent ?? '';
    expect(text).toContain('Some things may not come back as they were.');
    expect(text).toContain('It can take up to 36 hours');
    expect(text).toContain('Billing is not switched back on.');
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Restore project' })); });
    expect(fetchMock).toHaveBeenCalledWith('/api/cloud-targets/target-1/deletion/restore', expect.objectContaining({ method: 'POST' }));
    await waitFor(() => expect(pushMock).toHaveBeenCalled());
  });

  it('disables Restore only for the missing Google permission', async () => {
    const reason = `Your Google account doesn't have ${PROJECT_UNDELETE_PERMISSION} in ${PROJECT_ID}.`;
    const denied = { ...deletedBase, restoreDisabledReason: reason };
    stub({ deleted: [denied] });
    shown(<DeletedProjects initial={[denied]} />);
    const button = screen.getByRole('button', { name: `Restore ${PROJECT_ID}` });
    expect(isBlocked(button)).toBe(true);
    expect(gatedReason(button)).toBe(reason);
  });

  it('shows a permanently deleted project as such: no Restore, removable from the list', async () => {
    const gone: DeletedProject = { ...deletedBase, status: 'permanently_deleted', deletedFrom: 'outside', deletedBy: null };
    const fetchMock = stub({ deleted: [gone] });
    shown(<DeletedProjects initial={[gone]} />);
    expect(screen.getByText('Permanently deleted')).toBeTruthy();
    expect(screen.getByText(/outside Soldeck/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Restore/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: `Remove ${PROJECT_ID} from the list` }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('Its history stays in Activity. Nothing changes in Google Cloud.');
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Remove from list' })); });
    expect(fetchMock).toHaveBeenCalledWith('/api/cloud-targets/target-1/deletion/dismiss', expect.objectContaining({ method: 'POST' }));
    await waitFor(() => expect(screen.queryByText('Permanently deleted')).toBeNull());
  });

  it('offers "Add back to Soldeck" for a project somebody restored in Google Cloud', () => {
    const active: DeletedProject = { ...deletedBase, status: 'active_again' };
    stub({ deleted: [active] });
    shown(<DeletedProjects initial={[active]} />);
    expect(screen.getByText('Restored outside Soldeck: active again in Google Cloud')).toBeTruthy();
    expect(screen.getByRole('button', { name: `Add ${PROJECT_ID} back to Soldeck` })).toBeTruthy();
  });

  it('blurs the email of who deleted it, and the project ID when project IDs are hidden too', () => {
    stub({ deleted: [deletedBase] });
    const { container, unmount } = shown(<DeletedProjects initial={[deletedBase]} />, { hideSensitive: true, hideProjectIds: false });
    expect(container.querySelectorAll('[data-sensitive-state="hidden"]').length).toBe(1);
    expect(container.textContent).toContain(PROJECT_ID);
    expect(container.querySelector('[data-sensitive-value]')?.textContent ?? '').not.toContain('you@example.com');
    unmount();
    const both = shown(<DeletedProjects initial={[deletedBase]} />, { hideSensitive: true, hideProjectIds: true });
    expect(both.container.querySelectorAll('[data-sensitive-state="hidden"]').length).toBe(2);
    // The buttons do not name the project either.
    expect(screen.getByRole('button', { name: 'Restore project' })).toBeTruthy();
  });
});
