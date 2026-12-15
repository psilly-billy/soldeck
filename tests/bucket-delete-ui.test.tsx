// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bucketConsoleUrls, type BucketDetail, type BucketObservation } from '../packages/core/src/buckets';
import { BucketDetailView } from '../apps/web/src/components/buckets/bucket-detail';
import { BucketDangerZone } from '../apps/web/src/components/buckets/bucket-danger-zone';
import { OverrideDialogHost } from '../apps/web/src/components/override-dialog';
import { resetProjectAccessCache } from '../apps/web/src/components/project-access';
import { ALL_CHECKED_PERMISSIONS, summarizeProjectAccess } from '../packages/core/src/gcp-permissions';

afterEach(() => {
  cleanup();
  resetProjectAccessCache();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  window.history.replaceState(null, '', '/');
});

const externalDetail: BucketDetail = {
  origin: 'external',
  resourceId: '11111111-1111-4111-8111-111111111111',
  bucketName: 'ext-assets-bucket',
  lastKnownStatus: 'active',
  provisioned: true,
  disconnected: false,
  target: { id: '22222222-2222-4222-8222-222222222222', projectId: 'example-project', displayName: 'Sandbox' },
  environment: null,
  protectedEnvironments: [{ id: '33333333-3333-4333-8333-333333333333', name: 'production' }],
  capability: { canDelete: true, reason: null, code: null, mode: 'external_operation', requiresExternalWriteConfirmation: true, warnings: [] },
  consoleUrls: bucketConsoleUrls('example-project', 'ext-assets-bucket'),
};

const standardManagedDetail: BucketDetail = {
  ...externalDetail,
  origin: 'managed',
  bucketName: 'managed-uploads',
  environment: { id: '44444444-4444-4444-8444-444444444444', name: 'dev', applicationName: 'App', protectionTier: 'standard' },
  protectedEnvironments: [],
  capability: { canDelete: true, reason: null, code: null, mode: 'opentofu', requiresExternalWriteConfirmation: false, warnings: [] },
};

/** The answer of GET /api/cloud-targets/{id}/access for the given held permissions. */
function accessAnswer(granted: readonly string[]) {
  return Response.json({
    project: { cloudTargetId: externalDetail.target.id, projectId: 'example-project', name: 'Sandbox' },
    access: summarizeProjectAccess('example-project', granted, 'you@example.com'),
  });
}

const nonEmptyObs: BucketObservation = {
  identity: {
    projectId: 'example-project',
    projectNumber: '999000111',
    bucketName: 'ext-assets-bucket',
    timeCreated: '2026-01-01T00:00:00.000Z',
  },
  observedAt: '2026-12-02T12:00:00.000Z',
  metageneration: '3',
  location: 'US',
  locationType: 'multi-region',
  storageClass: 'STANDARD',
  uniformBucketLevelAccess: { enabled: true, lockedTime: null },
  publicAccessPrevention: 'enforced',
  versioning: { enabled: true },
  softDeletePolicy: { retentionDurationSeconds: '604800', effectiveTime: null },
  retentionPolicy: null,
  autoclass: null,
  lifecycle: { ruleCount: 0, rules: [] },
  labels: {},
  timeCreated: '2026-01-01T00:00:00.000Z',
  updated: null,
  objects: {
    hasObjects: true,
    hasNoncurrentVersions: true,
    sampledObjectCount: 5,
    sampledBytes: '5120',
    truncated: false,
    status: 'complete',
    errorCode: null,
  },
};

describe('Bucket deletion UX & safety gates', () => {
  it('blocks external deletion with the server reason when canDelete is false', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(nonEmptyObs)));
    render(
      <BucketDetailView
        initialDetail={{
          ...externalDetail,
          capability: { ...externalDetail.capability, canDelete: false, reason: 'This bucket still has a retention lock.' },
        }}
      />,
    );
    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
    expect(await screen.findByRole('heading', { name: 'Delete bucket from Google Cloud' })).toBeTruthy();
    expect((await screen.findAllByText('This bucket still has a retention lock.')).length).toBeGreaterThan(0);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: /Delete bucket…/ }).getAttribute('aria-disabled')).toBe('true');
  });

  it('a Managed bucket the server refuses to remove keeps the removal button visible, disabled with the reason', async () => {
    const requests: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method && init.method !== 'GET') requests.push(`${init.method} ${url}`);
      return Response.json({ ...nonEmptyObs, identity: { ...nonEmptyObs.identity, bucketName: 'managed-uploads' } });
    }));
    const reason = 'You do not have permission to delete this bucket.';
    render(
      <BucketDetailView
        initialDetail={{
          ...externalDetail,
          origin: 'managed',
          bucketName: 'managed-uploads',
          environment: { id: '44444444-4444-4444-8444-444444444444', name: 'dev', applicationName: 'App', protectionTier: 'standard' },
          capability: { canDelete: false, reason, code: null, mode: 'opentofu', requiresExternalWriteConfirmation: false, warnings: [] },
        }}
      />,
    );
    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
    const button = await screen.findByRole('button', { name: 'Delete bucket' });
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button.closest('[title]')?.getAttribute('title')).toBe(reason);
    expect(screen.queryByLabelText(/to delete it$/)).toBeNull();
    fireEvent.click(button);
    expect(requests).toEqual([]);
  });

  it('asks in one dialog (warnings, objects tick, typed name), treats HTTP 202 as in-progress, and displays partial failure while retaining context', async () => {
    const deletePayloads: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/observe')) return Response.json(nonEmptyObs);
      if (url.endsWith('/delete') && init?.method === 'POST') {
        deletePayloads.push(JSON.parse(String(init.body)));
        return Response.json({
          operation: {
            id: 'op-bucket-1',
            operationType: 'bucket_empty_and_delete',
            status: 'queued',
            result: { phase: 'validating', deletedGenerationCount: 0, deletedBytes: '0', partialDeletion: false, errorCode: null },
          },
        }, { status: 202 });
      }
      // What the dialog asks the server before showing the form.
      if (url.endsWith(`/api/external-resources/${externalDetail.resourceId}/delete`)) {
        return Response.json({
          resource: { id: externalDetail.resourceId, resourceType: 'bucket', nativeName: 'ext-assets-bucket' },
          permission: 'storage.buckets.delete',
          warnings: [
            { code: 'not_created_by_soldeck', message: "Soldeck didn't create this. Deleting it removes it from Google Cloud." },
            { code: 'protected_environment', message: 'This project also hosts the protected environment production.' },
          ],
          blocker: null,
          bucket: { objects: nonEmptyObs.objects, retentionLocked: false, softDeleteRetentionSeconds: 604800 },
        });
      }
      if (url.includes('/api/operations/op-bucket-1')) {
        return Response.json({
          id: 'op-bucket-1',
          operationType: 'bucket_empty_and_delete',
          status: 'failed',
          errorMessage: 'Object hold prevented deleting remaining objects.',
          result: { phase: 'emptying', deletedGenerationCount: 3, deletedBytes: '3072', partialDeletion: true, errorCode: 'object_hold' },
        });
      }
      return Response.json(externalDetail);
    }));

    render(<BucketDetailView initialDetail={externalDetail} />);
    await screen.findByText('Files counted (with older versions)');

    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
    fireEvent.click(screen.getByRole('button', { name: /Delete bucket…/ }));
    const submitBtn = screen.getByRole<HTMLButtonElement>('button', { name: 'Delete bucket' });
    expect(submitBtn.disabled).toBe(true);

    // Every warning the server will ask about is shown before anything is sent.
    const warnings = await screen.findByTestId('external-delete-warnings');
    expect(warnings.textContent).toContain("Soldeck didn't create this. Deleting it removes it from Google Cloud.");
    expect(warnings.textContent).toContain('This project also hosts the protected environment production.');

    fireEvent.change(screen.getByLabelText('Type ext-assets-bucket to confirm'), { target: { value: 'ext-assets-bucket' } });
    // The bucket holds objects: the name alone is not enough.
    expect(submitBtn.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(/Also delete the 5 objects in it/));
    expect(submitBtn.disabled).toBe(false);

    vi.useFakeTimers();
    await act(async () => {
      fireEvent.click(submitBtn);
    });

    // 202 Accepted must show in-progress, NOT completed!
    expect(screen.getByText(/Deletion has been accepted and is still running/i)).toBeTruthy();
    expect(screen.queryByText('Bucket deleted')).toBeNull();
    expect(deletePayloads).toEqual([{
      nameConfirmation: 'ext-assets-bucket',
      deleteObjects: true,
      confirmOverrides: ['not_created_by_soldeck', 'protected_environment', 'not_empty'],
    }]);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2600);
    });

    expect(screen.getByText('Partial object deletion occurred')).toBeTruthy();
    expect(screen.getByText(/Object hold prevented deleting remaining objects/)).toBeTruthy();
    // Bucket context remains visible after failure.
    expect(screen.getByRole('heading', { name: 'ext-assets-bucket' })).toBeTruthy();
  });

  // The dialog says what is true after the deletion: soft delete keeps the bucket for a time, or
  // nothing comes back. It never says "cannot be undone" of a bucket that can be restored.
  async function openExternalDialog(retention: number | null) {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/observe')) return Response.json(nonEmptyObs);
      if (url.endsWith(`/api/external-resources/${externalDetail.resourceId}/delete`)) {
        return Response.json({
          resource: { id: externalDetail.resourceId, resourceType: 'bucket', nativeName: 'ext-assets-bucket' },
          permission: 'storage.buckets.delete',
          warnings: [],
          blocker: null,
          bucket: { objects: nonEmptyObs.objects, retentionLocked: false, softDeleteRetentionSeconds: retention },
        });
      }
      return Response.json(externalDetail);
    }));
    render(<BucketDetailView initialDetail={externalDetail} />);
    await screen.findByText('Files counted (with older versions)');
    // The header menu item opens the dialog itself (from any tab).
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'More actions for ext-assets-bucket' }));
    });
    const menu = await screen.findByRole('menu');
    await act(async () => {
      fireEvent.click(within(menu).getByRole('menuitem', { name: 'Delete bucket…' }));
    });
    return screen.findByRole('dialog');
  }

  it('the header menu "Delete bucket…" opens the dialog, which names the soft-delete retention', async () => {
    const dialog = await openExternalDialog(604800);
    await waitFor(() => expect(dialog.textContent).toContain('Google Cloud keeps the bucket and its files for 7 days'));
    expect(dialog.textContent).not.toContain('This cannot be undone.');
    expect(within(dialog).getByLabelText('Type ext-assets-bucket to confirm')).toBeTruthy();
  });

  it('says the deletion cannot be undone when soft delete is off, and hedges when the bucket could not be read', async () => {
    const off = await openExternalDialog(0);
    await waitFor(() => expect(off.textContent).toContain('Soft delete is off for this bucket, so this cannot be undone.'));
    cleanup();
    const unknown = await openExternalDialog(null);
    await waitFor(() => expect(unknown.textContent).toContain('If soft delete is on for this bucket'));
  });

  it('disables the removal with the exact reason when the Google account lacks storage.buckets.delete', async () => {
    const requests: string[] = [];
    const granted = ALL_CHECKED_PERMISSIONS.filter(permission => permission !== 'storage.buckets.delete');
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method && init.method !== 'GET') requests.push(`${init.method} ${url}`);
      if (url.includes('/access')) return accessAnswer(granted);
      if (url.endsWith('/observe')) return Response.json({ ...nonEmptyObs, identity: { ...nonEmptyObs.identity, bucketName: 'managed-uploads' } });
      return Response.json(standardManagedDetail);
    }));
    render(<BucketDetailView initialDetail={standardManagedDetail} />);
    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
    const reason = "Your Google account doesn't have storage.buckets.delete in Sandbox.";
    await waitFor(() => {
      const button = screen.getByRole('button', { name: 'Delete bucket' });
      expect(button.getAttribute('aria-disabled')).toBe('true');
      expect(button.closest('[title]')?.getAttribute('title')).toBe(reason);
    });
    expect(screen.queryByLabelText(/to delete it$/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Delete bucket' }));
    expect(requests).toEqual([]);
  });

  it('keeps the removal enabled when Soldeck could not check the Google account', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('/access')) return Response.json({ error: 'Google Cloud could not be reached.' }, { status: 502 });
      if (url.endsWith('/observe')) return Response.json({ ...nonEmptyObs, identity: { ...nonEmptyObs.identity, bucketName: 'managed-uploads' } });
      return Response.json(standardManagedDetail);
    }));
    render(<BucketDetailView initialDetail={standardManagedDetail} />);
    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
    const input = await screen.findByLabelText('Type managed-uploads to delete it');
    fireEvent.change(input, { target: { value: 'managed-uploads' } });
    await waitFor(() => {
      const button = screen.getByRole('button', { name: 'Delete bucket' }) as HTMLButtonElement;
      expect(button.disabled).toBe(false);
      expect(button.getAttribute('aria-disabled')).not.toBe('true');
    });
  });

  it("the state bucket: the server's warning opens \"Are you sure?\" and Continue anyway re-sends with the override", async () => {
    const stateWarning = { code: 'state_bucket' as const, message: 'This bucket holds the records Soldeck uses to track your resources.' };
    const stateDetail: BucketDetail = {
      ...standardManagedDetail,
      bucketName: 'soldeck-state',
      capability: { ...standardManagedDetail.capability, warnings: [stateWarning] },
    };
    const bodies: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/access')) return accessAnswer(ALL_CHECKED_PERMISSIONS);
      if (init?.method === 'DELETE') {
        const body = JSON.parse(String(init.body));
        bodies.push(body);
        return body.confirmOverrides
          ? Response.json({ change: { id: 'chg-1', status: 'awaiting_confirmation' } })
          : Response.json({ error: stateWarning.message, code: 'confirmation_required', warnings: [stateWarning] }, { status: 409 });
      }
      return Response.json({ changes: [] });
    }));
    render(<><OverrideDialogHost /><BucketDangerZone detail={stateDetail} observation={null} observationError="" onMutated={() => undefined} deleteReason={null} /></>);
    // The warning is shown before anything is sent, and the delete stays available.
    expect(screen.getByTestId('bucket-delete-warnings').textContent).toContain(stateWarning.message);
    fireEvent.change(screen.getByLabelText('Type soldeck-state to delete it'), { target: { value: 'soldeck-state' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Delete bucket' }));
    });
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Are you sure?')).toBeTruthy();
    expect(within(dialog).getByText(stateWarning.message)).toBeTruthy();
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Continue anyway' }));
    });
    await screen.findByRole('button', { name: 'Confirm deletion' });
    expect(bodies).toEqual([
      { bucketNameConfirmation: 'soldeck-state' },
      { bucketNameConfirmation: 'soldeck-state', confirmOverrides: ['state_bucket'] },
    ]);
  });

  it('the state bucket: Cancel in "Are you sure?" sends nothing more and shows no error', async () => {
    const stateWarning = { code: 'state_bucket' as const, message: 'This bucket holds the records Soldeck uses to track your resources.' };
    const bodies: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') {
        bodies.push(JSON.parse(String(init.body)));
        return Response.json({ error: stateWarning.message, code: 'confirmation_required', warnings: [stateWarning] }, { status: 409 });
      }
      return Response.json({ changes: [] });
    }));
    const detail: BucketDetail = { ...standardManagedDetail, bucketName: 'soldeck-state' };
    render(<><OverrideDialogHost /><BucketDangerZone detail={detail} observation={null} observationError="" onMutated={() => undefined} deleteReason={null} /></>);
    fireEvent.change(screen.getByLabelText('Type soldeck-state to delete it'), { target: { value: 'soldeck-state' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Delete bucket' }));
    });
    const dialog = await screen.findByRole('dialog');
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(bodies).toHaveLength(1);
    expect(screen.queryByText(/Could not remove bucket/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Confirm deletion' })).toBeNull();
  });

  it('sends bucketNameConfirmation for Managed bucket removal and supports standalone Protected confirmation', async () => {
    const managedDetail: BucketDetail = {
      ...externalDetail,
      origin: 'managed',
      bucketName: 'managed-uploads',
      environment: { id: '44444444-4444-4444-8444-444444444444', name: 'production', applicationName: 'App', protectionTier: 'protected' },
      protectedEnvironments: [{ id: '44444444-4444-4444-8444-444444444444', name: 'production' }],
      capability: { canDelete: true, reason: null, code: null, mode: 'opentofu', requiresExternalWriteConfirmation: false, warnings: [] },
    };

    const requests: Array<{ url: string; method?: string; body?: unknown }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/observe')) return Response.json({ ...nonEmptyObs, identity: { ...nonEmptyObs.identity, bucketName: 'managed-uploads' } });
      if (init?.method === 'DELETE') {
        requests.push({ url, method: init.method, body: JSON.parse(String(init.body)) });
        return Response.json({ change: { id: 'chg-1', status: 'awaiting_confirmation' } });
      }
      if (url.includes('/api/changes/chg-1/confirm')) {
        requests.push({ url, method: init?.method, body: JSON.parse(String(init?.body)) });
        return Response.json({ id: 'chg-1', status: 'applying' });
      }
      return Response.json(managedDetail);
    }));

    render(<BucketDetailView initialDetail={managedDetail} />);
    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
    await screen.findByText(/including older versions of files/);
    // One "Danger zone" heading, not repeated in the panel title.
    expect(screen.getByRole('heading', { name: 'Delete bucket' })).toBeTruthy();
    expect(screen.queryByText(/Danger zone: /)).toBeNull();

    fireEvent.change(screen.getByLabelText('Type managed-uploads to delete it'), { target: { value: 'managed-uploads' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Delete bucket' }));
    });
    expect(requests[0]).toMatchObject({ method: 'DELETE', body: { bucketNameConfirmation: 'managed-uploads' } });

    fireEvent.change(screen.getByLabelText('Type production to confirm the deletion'), { target: { value: 'production' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Confirm deletion' }));
    });
    expect(requests[1]).toMatchObject({ url: '/api/changes/chg-1/confirm', body: { confirmationText: 'production' } });
  });
});
