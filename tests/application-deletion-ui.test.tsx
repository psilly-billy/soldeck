// @vitest-environment jsdom
/**
 * The Delete application dialog: it lists exactly what goes (by environment and type), asks once
 * for the bucket objects, the final backup and the typed name, sends every confirmation to the
 * server, then shows progress per resource and, when it stopped halfway, Retry and Cancel.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AppRouterContext, type AppRouterInstance,
} from '../apps/web/node_modules/next/dist/shared/lib/app-router-context.shared-runtime';
import {
  APPLICATION_DELETION_KEPT, summarizeDeletionRun, type ApplicationDeletionEnvironment, type ApplicationDeletionPreview,
  type ApplicationDeletionRun,
} from '../packages/core/src/application-deletion';

const { useWorkspaceMock } = vi.hoisted(() => ({ useWorkspaceMock: vi.fn() }));
vi.mock('@/components/workspace/workspace-context', () => ({ useWorkspace: useWorkspaceMock }));
vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({ useWorkspace: useWorkspaceMock }));

import { DeleteApplications, describeRunSummary } from '../apps/web/src/components/workspace/delete-application';
import { resetProjectAccessCache } from '../apps/web/src/components/project-access';
import { accessAnswer, allBut, deniedReason, gatedReason, isBlocked } from './project-access-fixtures';
import { ALL_CHECKED_PERMISSIONS } from '../packages/core/src/gcp-permissions';

afterEach(() => {
  cleanup();
  resetProjectAccessCache();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const router: AppRouterInstance = {
  back: vi.fn(), forward: vi.fn(), refresh: vi.fn(), push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), bfcacheId: 'test',
};

const APP = 'app-1';
const notify = vi.fn();

const preview: ApplicationDeletionPreview = {
  application: { id: APP, name: 'shop' },
  digest: 'digest-1',
  empty: false,
  environments: [
    {
      id: 'env-1', name: 'production', protectionTier: 'protected', cloudTargetId: 't-1', projectId: 'proj', projectName: 'Project',
      connected: true, hasCloudResources: true,
      groups: [
        { kind: 'service', count: 2, names: ['api', 'web'] },
        { kind: 'database', count: 1, names: ['orders-db'] },
        { kind: 'bucket', count: 1, names: ['shop-uploads'] },
      ],
      addedFromGoogleCloud: { names: ['legacy-api'], note: 'Soldeck did not create it. It is deleted from Google Cloud too.' },
      alsoDeleted: ['Container images built for these services'],
      requiredPermissions: ['run.services.delete', 'cloudsql.instances.delete', 'storage.buckets.delete'],
    },
    {
      id: 'env-2', name: 'staging', protectionTier: 'standard', cloudTargetId: 't-1', projectId: 'proj', projectName: 'Project',
      connected: true, hasCloudResources: false, groups: [], addedFromGoogleCloud: null, alsoDeleted: [], requiredPermissions: [],
    },
  ],
  totals: { environments: 2, resources: 5, byKind: { service: 3, database: 1, bucket: 1 } },
  databases: [{ name: 'orders-db', environmentName: 'production' }],
  buckets: [{ name: 'shop-uploads', environmentName: 'production', contents: 'has_objects', objectCount: 12, moreObjects: false }],
  kept: [...APPLICATION_DELETION_KEPT],
  blockers: [],
  warnings: [
    { code: 'permanent_delete', message: 'This permanently deletes shop.' },
    { code: 'protected_environment', message: 'production is a protected environment.' },
    { code: 'not_created_by_soldeck', message: 'legacy-api was added from Google Cloud, not created by Soldeck. Deleting the application deletes it from Google Cloud too.' },
  ],
  requires: { applicationName: true, databaseBackup: true, bucketObjects: true },
  deletion: null,
};

function runOf(status: ApplicationDeletionRun['status'], states: Partial<Record<string, 'waiting' | 'deleting' | 'deleted' | 'failed'>> = {}): ApplicationDeletionRun {
  const items = [
    { id: 'r-1', kind: 'service' as const, name: 'api' },
    { id: 'r-2', kind: 'service' as const, name: 'web' },
    { id: 'r-3', kind: 'database' as const, name: 'orders-db' },
    { id: 'r-4', kind: 'bucket' as const, name: 'shop-uploads' },
    { id: 'r-5', kind: 'service' as const, name: 'legacy-api', adopted: true },
  ].map(item => ({
    adopted: false, ...item, state: states[item.name] ?? 'waiting',
    reason: states[item.name] === 'failed' ? 'Google Cloud refused to delete it.' : null,
  }));
  const environments: ApplicationDeletionEnvironment[] = [{
    id: 'env-1', name: 'production', protectionTier: 'protected', cloudTargetId: 't-1', projectId: 'proj', projectName: 'Project',
    hasCloudResources: true, state: status === 'incomplete' ? 'failed' : 'deleting', reason: null, recordsRemoved: false, items,
  }];
  return {
    id: 'run-1', applicationId: APP, applicationName: 'shop', status, requestedBy: 'someone', attempt: 1,
    databaseBackup: { mode: 'final_backup', retentionDays: 30, keepExistingBackups: false }, confirmedOverrides: [],
    errorMessage: status === 'incomplete' ? '1 thing could not be deleted.' : null,
    createdAt: '2026-12-06T10:00:00.000Z', updatedAt: '2026-12-06T10:00:00.000Z', completedAt: null,
    environments, retainedBackups: [], summary: summarizeDeletionRun(environments),
  };
}

interface Call { url: string; method: string; body: unknown }

function stubFetch(options: {
  status?: ApplicationDeletionRun | null; preview?: ApplicationDeletionPreview; granted?: readonly string[];
  post?: (call: Call) => { status?: number; body: unknown };
}) {
  const calls: Call[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const call = { url, method, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (url.includes('/access')) return json(accessAnswer({ cloudTargetId: 't-1', granted: options.granted ?? ALL_CHECKED_PERMISSIONS }));
    if (method === 'GET' && url.endsWith('/deletion?view=status')) return json({ deletion: options.status ?? null });
    if (method === 'GET' && url.endsWith('/deletion')) return json(options.preview ?? preview);
    if (method === 'GET' && url.includes('/api/application-deletions/')) return json(options.status ?? runOf('running'));
    const answer = options.post?.(call) ?? { body: {} };
    return json(answer.body, answer.status ?? 202);
  });
  vi.stubGlobal('fetch', fetchMock);
  return calls;
}

function renderRow() {
  useWorkspaceMock.mockReturnValue({
    target: { id: 't-1', projectId: 'proj' }, notify,
    environments: [
      { id: 'env-1', name: 'production', applicationId: APP, applicationName: 'shop' },
      { id: 'env-2', name: 'staging', applicationId: APP, applicationName: 'shop' },
    ],
  });
  render(<AppRouterContext.Provider value={router}><DeleteApplications /></AppRouterContext.Provider>);
}

async function openDialog(name = 'Delete application') {
  fireEvent.click(await screen.findByRole('button', { name }));
  return screen.findByRole('dialog');
}

const mutations = (calls: Call[]) => calls.filter(call => call.method !== 'GET');

describe('Delete application dialog', () => {
  it('lists what goes, needs every answer once, sends them to the server and then shows progress per resource', async () => {
    const calls = stubFetch({ post: () => ({ body: { deleted: false, deletion: runOf('running', { api: 'deleted', web: 'deleting', 'legacy-api': 'deleted' }) } }) });
    renderRow();
    // One row for the application, however many environments it has.
    expect(screen.getAllByTestId('delete-application')).toHaveLength(1);
    const dialog = await openDialog();
    await within(dialog).findByTestId('application-deletion-review');

    expect(within(dialog).getByText(/This deletes 5 resources in 2 environments from\s+Google Cloud/)).toBeTruthy();
    const production = within(dialog).getByTestId('deletion-preview-production');
    expect(production.textContent).toContain('2 services: api, web');
    expect(production.textContent).toContain('1 database: orders-db');
    expect(production.textContent).toContain('1 bucket: shop-uploads');
    expect(production.textContent).toContain('Also deleted: Container images built for these services.');
    // What was added from Google Cloud is deleted there too, and the dialog says so before asking.
    expect(production.textContent).toContain('Added from Google Cloud: legacy-api. Soldeck did not create it. It is deleted from Google Cloud too.');
    expect(dialog.textContent).toContain('legacy-api was added from Google Cloud, not created by Soldeck.');
    expect(dialog.textContent).not.toContain('Stays in Google Cloud');
    expect(within(dialog).getByTestId('deletion-preview-staging').textContent).toContain('Nothing in Google Cloud');
    expect(within(dialog).getByText('What is not deleted')).toBeTruthy();
    expect(dialog.textContent).toContain('The connected project');
    expect(dialog.textContent).toContain('production is a protected environment.');
    expect(dialog.textContent).toContain('shop-uploads: 12 objects');
    // Plain language only.
    expect(dialog.textContent).not.toMatch(/OpenTofu|tofu|state bucket|marker|—/i);

    // The final backup is asked once, default keep 30 days.
    expect(within(dialog).getAllByRole('radio', { name: /Keep a final backup/ })).toHaveLength(1);
    expect(within(dialog).getByRole<HTMLInputElement>('radio', { name: /Keep a final backup/ }).checked).toBe(true);
    expect(within(dialog).getByRole<HTMLInputElement>('textbox', { name: 'Keep it for' }).value).toBe('30');

    const submit = () => within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Delete application' });
    await waitFor(() => expect(gatedReason(submit())).toBeNull());
    expect(submit().disabled).toBe(true);
    fireEvent.change(within(dialog).getByRole('textbox', { name: /to confirm/ }), { target: { value: 'shop' } });
    // The typed name is not enough while the bucket still has objects.
    expect(submit().disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /Also delete the objects in this bucket/ }));
    expect(submit().disabled).toBe(false);
    expect(mutations(calls)).toHaveLength(0);
    fireEvent.click(submit());

    await within(dialog).findByTestId('application-deletion-progress');
    expect(mutations(calls)).toEqual([{
      url: `/api/applications/${APP}/deletion`, method: 'POST',
      body: {
        applicationName: 'shop', previewDigest: 'digest-1',
        databaseBackup: { mode: 'final_backup', retentionDays: 30, keepExistingBackups: false },
        // Every listed warning goes with the one confirmation, the resource Soldeck did not create included.
        deleteBucketObjects: true, confirmOverrides: ['permanent_delete', 'protected_environment', 'not_created_by_soldeck'],
      },
    }]);
    const progress = within(dialog).getByTestId('deletion-environment-production');
    expect(progress.textContent).toContain('service apiDeleted');
    expect(progress.textContent).toContain('service webDeleting');
    expect(progress.textContent).toContain('database orders-dbWaiting');
    expect(progress.textContent).toContain('service legacy-apiDeleted');
    expect(within(dialog).getByTestId('application-deletion-summary').textContent).toBe('2 deleted, 3 waiting.');
    expect(within(dialog).queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('lists topics and alerts by name like every other kind', async () => {
    const [production, staging] = preview.environments;
    stubFetch({ preview: {
      ...preview,
      environments: [{
        ...production,
        groups: [...production.groups, { kind: 'topic', count: 2, names: ['orders', 'refunds'] }, { kind: 'alert', count: 1, names: ['web-down'] }],
        requiredPermissions: [...production.requiredPermissions, 'pubsub.topics.delete', 'monitoring.alertPolicies.delete'],
      }, staging],
      totals: { environments: 2, resources: 8, byKind: { service: 3, database: 1, bucket: 1, topic: 2, alert: 1 } },
    } });
    renderRow();
    const dialog = await openDialog();
    await within(dialog).findByTestId('application-deletion-review');
    const shown = within(dialog).getByTestId('deletion-preview-production').textContent;
    expect(shown).toContain('2 topics: orders, refunds');
    expect(shown).toContain('1 alert: web-down');
    expect(within(dialog).getByText(/This deletes 8 resources in 2 environments from\s+Google Cloud/)).toBeTruthy();
  });

  it('skipping the final backup is sent as its own confirmation', async () => {
    const calls = stubFetch({
      preview: { ...preview, buckets: [], requires: { ...preview.requires, bucketObjects: false } },
      post: () => ({ body: { deleted: false, deletion: runOf('running') } }),
    });
    renderRow();
    const dialog = await openDialog();
    await within(dialog).findByTestId('application-deletion-review');
    fireEvent.click(within(dialog).getByRole('radio', { name: /Delete without a final backup/ }));
    fireEvent.change(within(dialog).getByRole('textbox', { name: /to confirm/ }), { target: { value: 'shop' } });
    await waitFor(() => expect(gatedReason(within(dialog).getByRole('button', { name: 'Delete application' }))).toBeNull());
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete application' }));
    await within(dialog).findByTestId('application-deletion-progress');
    expect(mutations(calls)[0].body).toEqual({
      applicationName: 'shop', previewDigest: 'digest-1', databaseBackup: { mode: 'none' },
      confirmOverrides: ['permanent_delete', 'protected_environment', 'not_created_by_soldeck', 'skip_safety_step'],
    });
  });

  it('is disabled only by a missing Google permission (named) or by something that blocks the start', async () => {
    stubFetch({ granted: allBut('cloudsql.instances.delete') });
    renderRow();
    const dialog = await openDialog();
    await within(dialog).findByTestId('application-deletion-review');
    fireEvent.change(within(dialog).getByRole('textbox', { name: /to confirm/ }), { target: { value: 'shop' } });
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /Also delete the objects/ }));
    const reason = deniedReason('cloudsql.instances.delete');
    await waitFor(() => expect(gatedReason(within(dialog).getByRole('button', { name: 'Delete application' }))).toBe(reason));
    expect(isBlocked(within(dialog).getByRole('button', { name: 'Delete application' }))).toBe(true);
    expect(within(dialog).getAllByRole('status').some(node => node.textContent?.includes(reason))).toBe(true);
    cleanup();
    resetProjectAccessCache();

    stubFetch({ preview: { ...preview, blockers: [{ environmentId: 'env-1', message: 'Something is still running in production. Wait for it to finish.' }] } });
    renderRow();
    const blocked = await openDialog();
    await within(blocked).findByTestId('application-deletion-review');
    expect(within(blocked).getByText('This cannot start yet')).toBeTruthy();
    expect(gatedReason(within(blocked).getByRole('button', { name: 'Delete application' })))
      .toBe('Something is still running in production. Wait for it to finish.');
  });

  it('needs compute.networks.removePeering when an environment has a database Soldeck created, and only then', async () => {
    const withCleanup: ApplicationDeletionPreview = {
      ...preview,
      environments: preview.environments.map(environment => environment.id === 'env-1'
        ? { ...environment, requiredPermissions: [...environment.requiredPermissions, 'compute.networks.removePeering'] }
        : environment),
    };
    const fill = (dialog: HTMLElement) => {
      fireEvent.change(within(dialog).getByRole('textbox', { name: /to confirm/ }), { target: { value: 'shop' } });
      fireEvent.click(within(dialog).getByRole('checkbox', { name: /Also delete the objects/ }));
    };
    const reason = deniedReason('compute.networks.removePeering');

    // Missing: the button is blocked and says which permission.
    stubFetch({ preview: withCleanup, granted: allBut('compute.networks.removePeering') });
    renderRow();
    const dialog = await openDialog();
    await within(dialog).findByTestId('application-deletion-review');
    fill(dialog);
    await waitFor(() => expect(gatedReason(within(dialog).getByRole('button', { name: 'Delete application' }))).toBe(reason));
    expect(isBlocked(within(dialog).getByRole('button', { name: 'Delete application' }))).toBe(true);
    cleanup();
    resetProjectAccessCache();

    // Held: nothing blocks.
    stubFetch({ preview: withCleanup });
    renderRow();
    const allowed = await openDialog();
    await within(allowed).findByTestId('application-deletion-review');
    fill(allowed);
    await waitFor(() => expect(isBlocked(within(allowed).getByRole('button', { name: 'Delete application' }))).toBe(false));
    expect(gatedReason(within(allowed).getByRole('button', { name: 'Delete application' }))).toBeNull();
    cleanup();
    resetProjectAccessCache();

    // Missing, but no environment needs the cleanup (no database Soldeck created): not asked for.
    stubFetch({ granted: allBut('compute.networks.removePeering') });
    renderRow();
    const unaffected = await openDialog();
    await within(unaffected).findByTestId('application-deletion-review');
    fill(unaffected);
    await waitFor(() => expect(isBlocked(within(unaffected).getByRole('button', { name: 'Delete application' }))).toBe(false));
    expect(gatedReason(within(unaffected).getByRole('button', { name: 'Delete application' }))).toBeNull();
  });

  it('a deletion that stopped halfway is marked on the page and offers Retry and Cancel without typing again', async () => {
    const incomplete = runOf('incomplete', { api: 'deleted', web: 'deleted', 'orders-db': 'failed', 'shop-uploads': 'failed', 'legacy-api': 'deleted' });
    const calls = stubFetch({
      status: incomplete,
      post: call => ({ body: call.url.endsWith('/retry') ? runOf('running', { api: 'deleted', web: 'deleted', 'legacy-api': 'deleted' }) : { ...incomplete, status: 'cancelled' } }),
    });
    renderRow();
    expect(await screen.findByText('Deletion incomplete')).toBeTruthy();
    expect(screen.getByText(/3 deleted, 2 not finished\. What remains is still in Google Cloud/)).toBeTruthy();
    const dialog = await openDialog('Review deletion');
    await within(dialog).findByTestId('application-deletion-progress');
    // No list is read again and nothing is asked again.
    expect(calls.some(call => call.method === 'GET' && call.url.endsWith('/deletion'))).toBe(false);
    expect(within(dialog).queryByRole('textbox')).toBeNull();
    const production = within(dialog).getByTestId('deletion-environment-production');
    // The reason every unfinished resource shares is said once, and may be a long unbroken text.
    expect(within(production).getAllByText('Google Cloud refused to delete it.')).toHaveLength(1);
    expect(within(production).getByTestId('deletion-environment-reason').className).toContain('[overflow-wrap:anywhere]');
    expect(within(production).getAllByText('Not finished').length).toBeGreaterThan(0);
    expect(production.textContent).toContain('may already be gone from Google Cloud. Retry deletes what is left.');
    // The dialog keeps the focus when the button that had it goes away (the dialog moves it in a moment after opening).
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    expect(within(dialog).getByRole('button', { name: 'Cancel what remains' })).toBeTruthy();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(within(dialog).queryByRole('button', { name: 'Retry' })).toBeNull());
    expect(mutations(calls)).toEqual([{ url: `/api/applications/${APP}/deletion/retry`, method: 'POST', body: undefined }]);
    expect(within(dialog).getByTestId('application-deletion-summary').textContent).toBe('3 deleted, 2 waiting.');
  });

  it('Cancel leaves what remains and says so', async () => {
    const incomplete = runOf('incomplete', { api: 'deleted', 'orders-db': 'failed' });
    const calls = stubFetch({ status: incomplete, post: () => ({ body: { ...incomplete, status: 'cancelled' } }) });
    renderRow();
    const dialog = await openDialog('Review deletion');
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Cancel what remains' }));
    expect(await within(dialog).findByText(/The deletion was cancelled/)).toBeTruthy();
    expect(mutations(calls)).toEqual([{ url: `/api/applications/${APP}/deletion/cancel`, method: 'POST', body: undefined }]);
    expect(within(dialog).queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('an application with nothing in Google Cloud deletes after a simple confirmation', async () => {
    const empty: ApplicationDeletionPreview = {
      ...preview, empty: true, digest: 'digest-empty',
      environments: [preview.environments[1]], totals: { environments: 1, resources: 0, byKind: {} },
      databases: [], buckets: [], warnings: [{ code: 'permanent_delete', message: 'This permanently deletes shop.' }],
      requires: { applicationName: false, databaseBackup: false, bucketObjects: false },
    };
    const calls = stubFetch({ preview: empty, post: () => ({ status: 200, body: { deleted: true, deletion: null } }) });
    renderRow();
    const dialog = await openDialog();
    expect(await within(dialog).findByText(/Nothing of this application exists in Google Cloud/)).toBeTruthy();
    expect(within(dialog).queryByRole('textbox')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete application' }));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith('/projects/t-1'));
    expect(mutations(calls)).toEqual([{ url: `/api/applications/${APP}/deletion`, method: 'POST', body: { confirmOverrides: ['permanent_delete'] } }]);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: 'Application deleted' }));
  });

  it('summarises a run in plain words', () => {
    expect(describeRunSummary({ summary: { deleted: 3, failed: 1, remaining: 2 } })).toBe('3 deleted, 1 not finished, 1 waiting');
    expect(describeRunSummary({ summary: { deleted: 0, failed: 0, remaining: 0 } })).toBe('0 deleted');
  });
});
