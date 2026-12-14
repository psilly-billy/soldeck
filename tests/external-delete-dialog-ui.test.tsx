// @vitest-environment jsdom
/**
 * Round 18: the one dialog that deletes a resource Soldeck did not create. It shows what the
 * server will ask about, takes the typed name (and the database backup choice), then follows the
 * deletion to a clear result. The control is disabled only by a missing Google permission.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OverrideDialogHost } from '../apps/web/src/components/override-dialog';
import { resetProjectAccessCache } from '../apps/web/src/components/project-access';
import { structuralActionReason } from '../apps/web/src/components/resource-detail/resource-settings';
import { ExternalDeleteAction, ExternalDeleteDialog, type ExternalDeleteTarget } from '../apps/web/src/components/workspace/external-delete-dialog';
import type { WorkspaceResource } from '../apps/web/src/components/workspace/model';
import { ALL_CHECKED_PERMISSIONS, summarizeProjectAccess } from '../packages/core/src/gcp-permissions';

const push = vi.hoisted(() => vi.fn());
// `next` is installed under apps/web only, so its module is mocked by path.
vi.mock('../apps/web/node_modules/next/navigation.js', () => ({ useRouter: () => ({ push }) }));

afterEach(() => {
  cleanup();
  push.mockReset();
  resetProjectAccessCache();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const NOT_CREATED = { code: 'not_created_by_soldeck', message: "Soldeck didn't create this. Deleting it removes it from Google Cloud." };
const database: ExternalDeleteTarget = { id: 'db-1', kind: 'database', name: 'orders-db', projectId: 'example-project' };
const service: ExternalDeleteTarget = { id: 'svc-1', kind: 'service', name: 'legacy-api', projectId: 'example-project' };

function previewOf(target: ExternalDeleteTarget, extra: Record<string, unknown> = {}) {
  return {
    resource: { id: target.id, resourceType: target.kind, nativeName: target.name },
    permission: 'x', warnings: [NOT_CREATED], blocker: null,
    ...(target.kind === 'database' ? { database: { deletionProtection: false, replicaOf: null } } : {}),
    ...extra,
  };
}

/** Stubs fetch: the preview, the delete (answered by `onDelete`) and the operation poll. */
function stub(target: ExternalDeleteTarget, options: {
  preview?: unknown;
  onDelete?: (body: Record<string, unknown>) => Response;
  finished?: Record<string, unknown>;
} = {}) {
  const bodies: Record<string, unknown>[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith(`/api/external-resources/${target.id}/delete`)) {
      if (init?.method !== 'POST') return Response.json(options.preview ?? previewOf(target));
      const body = JSON.parse(String(init.body));
      bodies.push(body);
      return options.onDelete?.(body) ?? Response.json({ operation: { id: 'op-1', status: 'queued', result: null } }, { status: 202 });
    }
    if (url.includes('/api/operations/op-1')) return Response.json({ id: 'op-1', status: 'succeeded', result: null, ...options.finished });
    throw new Error(`Unexpected request ${url}`);
  }));
  return bodies;
}

const typeName = (name: string) => fireEvent.change(screen.getByLabelText(`Type ${name} to confirm`), { target: { value: name } });

describe('ExternalDeleteDialog', () => {
  it('a database: warning, what is deleted, typed name, keep a final backup for 30 days by default, then the result', async () => {
    const bodies = stub(database, {
      finished: { result: { deleted: {}, alreadyGone: false, finalBackup: { retentionDays: 30, keepExistingBackups: false } } },
    });
    render(<ExternalDeleteDialog target={database} onClose={() => undefined} />);
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('Delete database orders-db?');
    expect(dialog.textContent).toContain('This deletes the Cloud SQL instance and every database in it from example-project, using your Google account.');
    expect((await screen.findByTestId('external-delete-warnings')).textContent).toContain(NOT_CREATED.message);

    // The safe choice is selected: keep a final backup for 30 days.
    const keep = await screen.findByRole<HTMLInputElement>('radio', { name: /Keep a final backup/ });
    expect(keep.checked).toBe(true);
    expect(screen.getByLabelText<HTMLInputElement>('Keep it for').value).toBe('30');

    const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'Delete database' });
    expect(submit.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Type orders-db to confirm'), { target: { value: 'orders' } });
    expect(submit.disabled).toBe(true);
    typeName('orders-db');
    expect(submit.disabled).toBe(false);

    vi.useFakeTimers();
    await act(async () => { fireEvent.click(submit); });
    expect(bodies).toEqual([{
      nameConfirmation: 'orders-db', backup: { mode: 'final_backup', retentionDays: 30, keepExistingBackups: false },
      confirmOverrides: ['not_created_by_soldeck'],
    }]);
    // Accepted is not deleted yet.
    expect(screen.getByText('Deleting orders-db…')).toBeTruthy();
    expect(screen.queryByText('Deleted orders-db')).toBeNull();

    await act(async () => { await vi.advanceTimersByTimeAsync(2600); });
    expect(screen.getByText('Deleted orders-db')).toBeTruthy();
    expect(screen.getByText('Final backup kept')).toBeTruthy();
    expect(screen.getByRole('dialog').textContent).toContain('Cloud SQL keeps a final backup for 30 days.');
  });

  it('keeps the typed name and the progress when the page builds the same target again (round 19)', async () => {
    // Found live: the workspace passes a new target object on every refresh, which emptied the form
    // and, after the deletion started, swapped its progress for "External Resource not found."
    stub(service);
    const { rerender } = render(<ExternalDeleteDialog target={{ ...service }} onClose={() => undefined} />);
    await screen.findByTestId('external-delete-warnings');
    typeName('legacy-api');
    rerender(<ExternalDeleteDialog target={{ ...service }} onClose={() => undefined} />);
    expect(screen.getByLabelText<HTMLInputElement>('Type legacy-api to confirm').value).toBe('legacy-api');
    vi.useFakeTimers();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete service' })); });
    rerender(<ExternalDeleteDialog target={{ ...service }} onClose={() => undefined} />);
    expect(screen.getByText('Deleting legacy-api…')).toBeTruthy();
    // The button that was pressed is gone: the focus stays in the dialog.
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close and keep deleting' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(2600); });
    rerender(<ExternalDeleteDialog target={{ ...service }} onClose={() => undefined} />);
    expect(screen.getByText('Deleted legacy-api')).toBeTruthy();
    // Closing and asking again starts with an empty form.
    vi.useRealTimers();
    rerender(<ExternalDeleteDialog target={null} onClose={() => undefined} />);
    rerender(<ExternalDeleteDialog target={{ ...service }} onClose={() => undefined} />);
    expect((await screen.findByLabelText<HTMLInputElement>('Type legacy-api to confirm')).value).toBe('');
  });

  it('on a detail page it goes back to the Resources tab once the resource is gone, not before and not after a refusal', async () => {
    const href = '/projects/target-1/environments/env-1?tab=resources&kind=service';
    stub(service);
    const { unmount } = render(<ExternalDeleteDialog target={service} onClose={() => undefined} doneHref={href} />);
    await screen.findByTestId('external-delete-warnings');
    typeName('legacy-api');
    vi.useFakeTimers();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete service' })); });
    expect(screen.getByText('Deleting legacy-api…')).toBeTruthy();
    expect(push).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(2600); });
    expect(push).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledWith(href);
    unmount();
    vi.useRealTimers();
    push.mockReset();

    // Google refused: the page still shows a resource that exists, so it stays.
    stub(service, { finished: { status: 'failed', errorMessage: 'Your Google account cannot delete this service.' } });
    render(<ExternalDeleteDialog target={service} onClose={() => undefined} doneHref={href} />);
    await screen.findByTestId('external-delete-warnings');
    typeName('legacy-api');
    vi.useFakeTimers();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete service' })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2600); });
    expect(screen.getByText('legacy-api was not deleted')).toBeTruthy();
    expect(push).not.toHaveBeenCalled();
  });

  it('deleting without a final backup is asked about separately, and Continue anyway re-sends with it accepted', async () => {
    const skip = { code: 'skip_safety_step', message: 'orders-db is deleted without a final backup. Its data and all of its backups are gone for good.' };
    const bodies = stub(database, {
      onDelete: body => (body.confirmOverrides as string[]).includes('skip_safety_step')
        ? Response.json({ operation: { id: 'op-1', status: 'queued', result: null } }, { status: 202 })
        : Response.json({ error: skip.message, code: 'confirmation_required', warnings: [skip] }, { status: 409 }),
    });
    render(<><OverrideDialogHost /><ExternalDeleteDialog target={database} onClose={() => undefined} /></>);
    fireEvent.click(await screen.findByRole('radio', { name: /Delete without a final backup/ }));
    typeName('orders-db');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete database' })); });
    const sure = (await screen.findByText('Are you sure?')).closest('[role="dialog"]') as HTMLElement;
    expect(within(sure).getByText(skip.message)).toBeTruthy();
    await act(async () => { fireEvent.click(within(sure).getByRole('button', { name: 'Continue anyway' })); });
    await screen.findByText('Deleting orders-db…');
    expect(bodies).toEqual([
      { nameConfirmation: 'orders-db', backup: { mode: 'none' }, confirmOverrides: ['not_created_by_soldeck'] },
      { nameConfirmation: 'orders-db', backup: { mode: 'none' }, confirmOverrides: ['not_created_by_soldeck', 'skip_safety_step'] },
    ]);
  });

  it('a read replica has no backup choice; deletion protection is explained, not switched off', async () => {
    stub(database, { preview: previewOf(database, { database: { deletionProtection: false, replicaOf: 'orders-main' } }) });
    const view = render(<ExternalDeleteDialog target={database} onClose={() => undefined} />);
    await screen.findByText(/This is a read replica of orders-main/);
    expect(screen.queryByRole('radio')).toBeNull();
    typeName('orders-db');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Delete database' }).disabled).toBe(false);
    view.unmount();

    stub(database, { preview: previewOf(database, { database: { deletionProtection: true, replicaOf: null } }) });
    render(<ExternalDeleteDialog target={database} onClose={() => undefined} />);
    expect((await screen.findByText('Deletion protection is on')).parentElement?.textContent)
      .toContain('Soldeck does not switch it off.');
  });

  it('a service: every warning is shown and sent, and a Google refusal is the result', async () => {
    const system = { code: 'system_resource', message: 'This is part of Soldeck. Deleting it stops deploys from GitHub.' };
    const reason = "Your Google account doesn't have run.services.delete on legacy-api.";
    const bodies = stub(service, {
      preview: previewOf(service, { warnings: [NOT_CREATED, system] }),
      finished: { status: 'failed', errorMessage: reason },
    });
    const finished = vi.fn();
    render(<ExternalDeleteDialog target={service} onClose={() => undefined} onFinished={finished} />);
    expect((await screen.findByText(system.message)).closest('[data-testid]')?.textContent).toContain(NOT_CREATED.message);
    expect(screen.getByRole('dialog').textContent).toContain('This deletes the Cloud Run service and every revision of it from example-project');
    typeName('legacy-api');
    vi.useFakeTimers();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete service' })); });
    expect(bodies).toEqual([{ nameConfirmation: 'legacy-api', confirmOverrides: ['not_created_by_soldeck', 'system_resource'] }]);
    await act(async () => { await vi.advanceTimersByTimeAsync(2600); });
    expect(screen.getByText('legacy-api was not deleted')).toBeTruthy();
    expect(screen.getByText(reason)).toBeTruthy();
    expect(finished).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed' }));
  });

  it('a server refusal (wrong name, something else running) stays in the dialog as the reason', async () => {
    stub(service, {
      onDelete: () => Response.json({ error: 'Another operation is already running on legacy-api. Wait for it to finish.', code: 'resource_busy' }, { status: 409 }),
    });
    render(<ExternalDeleteDialog target={service} onClose={() => undefined} />);
    await screen.findByTestId('external-delete-warnings');
    typeName('legacy-api');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete service' })); });
    expect(await screen.findByText('Another operation is already running on legacy-api. Wait for it to finish.')).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Delete service' }).disabled).toBe(false);
  });
});

describe('the delete control is disabled only by a missing Google permission', () => {
  const access = { cloudTargetId: 'target-1', project: 'Sandbox' };
  const answer = (granted: readonly string[]) => vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.includes('/access')) {
      return Response.json({
        project: { cloudTargetId: 'target-1', projectId: 'example-project', name: 'Sandbox' },
        access: summarizeProjectAccess('example-project', granted, 'you@example.com'),
      });
    }
    return Response.json(previewOf(service));
  }));

  it('missing run.services.delete: the button stays visible, disabled, with the exact reason', async () => {
    answer(ALL_CHECKED_PERMISSIONS.filter(permission => permission !== 'run.services.delete'));
    render(<ExternalDeleteAction target={service} access={access} />);
    const reason = "Your Google account doesn't have run.services.delete in Sandbox.";
    await waitFor(() => {
      const button = screen.getByRole('button', { name: 'Delete service…' });
      expect(button.getAttribute('aria-disabled')).toBe('true');
      expect(button.closest('[title]')?.getAttribute('title')).toBe(reason);
    });
    expect(screen.getByText(reason, { selector: 'p' })).toBeTruthy();
  });

  it('with the permission it opens the dialog', async () => {
    answer(ALL_CHECKED_PERMISSIONS);
    render(<ExternalDeleteAction target={service} access={access} />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Delete service…' }).getAttribute('aria-disabled')).not.toBe('true'));
    fireEvent.click(screen.getByRole('button', { name: 'Delete service…' }));
    expect((await screen.findByRole('dialog')).textContent).toContain('Delete service legacy-api?');
  });

  it('model: a paused workspace or a change in progress does not disable deleting an external resource; a missing permission does', () => {
    const external = { origin: 'external', kind: 'secret', name: 'stripe-key', busy: true } as WorkspaceResource;
    const allowed = () => null;
    const denied = (permission: string | readonly string[]) => `Your Google account doesn't have ${String(permission)} in Sandbox.`;
    expect(structuralActionReason(external, false, true, 'A deployment is running.', allowed, 'delete')).toBeNull();
    expect(structuralActionReason(external, false, false, null, denied, 'delete'))
      .toBe("Your Google account doesn't have secretmanager.secrets.delete in Sandbox.");
    // A Managed resource keeps its own rules.
    const managed = { ...external, origin: 'managed' } as WorkspaceResource;
    expect(structuralActionReason(managed, false, true, 'A deployment is running.', allowed, 'delete')).toBe('A change to this Secret is in progress.');
  });
});
