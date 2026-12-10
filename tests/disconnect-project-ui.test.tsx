// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AppRouterContext, type AppRouterInstance,
} from '../apps/web/node_modules/next/dist/shared/lib/app-router-context.shared-runtime';
import type { ProjectDisconnectPreview } from '../packages/core/src/project-disconnect';
import { SensitiveProvider } from '../apps/web/src/components/sensitive';
import { DisconnectProject } from '../apps/web/src/components/workspace/disconnect-project';

const { pushMock } = vi.hoisted(() => ({ pushMock: vi.fn() }));
const router: AppRouterInstance = {
  back: vi.fn(), forward: vi.fn(), refresh: vi.fn(), push: pushMock, replace: vi.fn(), prefetch: vi.fn(), bfcacheId: 'test',
};

const PROJECT_ID = 'example-project';
vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({
  useWorkspace: () => ({
    target: {
      id: 'target-1', organizationId: 'org-1', projectId: 'example-project', displayName: 'Project',
      defaultRegion: 'europe-west1', status: 'healthy', diagnostics: [],
    },
  }),
}));

const managed: ProjectDisconnectPreview = {
  cloudTargetId: 'target-1', projectId: PROJECT_ID, displayName: 'Project',
  managed: [{ resourceType: 'database', count: 1 }, { resourceType: 'service', count: 2 }],
  waitingChanges: 1, confirmationRequired: true, message: 'Soldeck manages 1 Cloud SQL database and 2 Cloud Run services in example-project.',
};
const empty: ProjectDisconnectPreview = {
  ...managed, managed: [], waitingChanges: 0, confirmationRequired: false, message: null,
};

interface Sent { method: string; body: unknown }

function stub(preview: ProjectDisconnectPreview, onDelete: (sent: Sent) => Response = () => new Response(null, { status: 204 })) {
  const sent: Sent[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/disconnection')) return Response.json(preview);
    if (url.endsWith('/api/cloud-targets/target-1') && init?.method === 'DELETE') {
      const entry = { method: 'DELETE', body: init.body === undefined ? undefined : JSON.parse(String(init.body)) };
      sent.push(entry);
      return onDelete(entry);
    }
    return Response.json({});
  }));
  return sent;
}

function shown() {
  return render(
    <AppRouterContext.Provider value={router}>
      <SensitiveProvider initialPreferences={{ hideSensitive: false }}><DisconnectProject disconnected={false} /></SensitiveProvider>
    </AppRouterContext.Provider>,
  );
}

beforeEach(() => { pushMock.mockReset(); window.localStorage.clear(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function openDialog() {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Disconnect project' })); });
  return screen.findByRole('dialog');
}

describe('Disconnect project in the Danger zone', () => {
  it('lists what keeps running and billing, says nothing is deleted, and sends the typed project ID', async () => {
    const sent = stub(managed);
    shown();
    const dialog = await openDialog();
    await within(dialog).findByRole('list', { name: 'Resources that keep running' });
    const text = dialog.textContent ?? '';
    expect(text).toContain('Disconnecting deletes nothing in Google Cloud.');
    expect(text).toContain('These keep running in Google Cloud, and Google keeps billing for them:');
    expect([...within(dialog).getByRole('list', { name: 'Resources that keep running' }).querySelectorAll('li')].map(item => item.textContent))
      .toEqual(['1 Cloud SQL database', '2 Cloud Run services']);
    expect(text).toContain('1 change is still running or waiting in this project.');

    const confirm = within(dialog).getByRole('button', { name: 'Disconnect project' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'example-projec' } });
    expect(confirm.disabled).toBe(true);
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: PROJECT_ID } });
    expect(confirm.disabled).toBe(false);
    await act(async () => { fireEvent.click(confirm); });
    expect(sent).toEqual([{ method: 'DELETE', body: { confirmProjectId: PROJECT_ID } }]);
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith('/'));
  });

  it('asks for nothing more when Soldeck manages nothing there', async () => {
    const sent = stub(empty);
    shown();
    const dialog = await openDialog();
    await within(dialog).findByText(/Soldeck manages nothing in this project/);
    expect(within(dialog).queryByRole('textbox')).toBeNull();
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Disconnect project' })); });
    expect(sent).toEqual([{ method: 'DELETE', body: undefined }]);
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith('/'));
  });

  it('when something was added meanwhile, the server asks and the dialog shows it and asks for the project ID', async () => {
    const sent = stub(empty, entry => entry.body === undefined
      ? Response.json({ error: managed.message, code: 'disconnect_confirmation_required', disconnect: managed }, { status: 409 })
      : new Response(null, { status: 204 }));
    shown();
    const dialog = await openDialog();
    await within(dialog).findByText(/Soldeck manages nothing in this project/);
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Disconnect project' })); });
    await within(dialog).findByRole('list', { name: 'Resources that keep running' });
    expect(pushMock).not.toHaveBeenCalled();
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: PROJECT_ID } });
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Disconnect project' })); });
    expect(sent.map(entry => entry.body)).toEqual([undefined, { confirmProjectId: PROJECT_ID }]);
    await waitFor(() => expect(pushMock).toHaveBeenCalledWith('/'));
  });
});
