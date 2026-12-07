// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceResource } from '../apps/web/src/components/workspace/model';

const { useWorkspaceMock } = vi.hoisted(() => ({
  useWorkspaceMock: vi.fn(),
}));

vi.mock('@/components/workspace/workspace-context', () => ({
  useWorkspace: useWorkspaceMock,
}));

import { RemoveResourceDialog } from '../apps/web/src/components/workspace/remove-resource-dialog';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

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

describe('RemoveResourceDialog for Managed buckets', () => {
  it('shows accurate delete-every-object and soft-delete copy and submits exact bucketNameConfirmation', async () => {
    const removeResource = vi.fn().mockResolvedValue(undefined);
    const askRemove = vi.fn();

    useWorkspaceMock.mockReturnValue({
      removing: managedBucket,
      askRemove,
      removeResource,
      protectedEnvironment: false,
      environment: { id: 'env-1', name: 'staging', protectionTier: 'standard' },
      target: { id: 't-1', projectId: 'soldeck-sandbox' },
      locked: false,
      lockReason: null,
    });

    render(<RemoveResourceDialog />);

    expect(screen.getByText(/deletes every object in a bucket it created, including older versions/i)).toBeTruthy();
    expect(screen.getByText(/soft delete may still keep recoverable copies/i)).toBeTruthy();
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
