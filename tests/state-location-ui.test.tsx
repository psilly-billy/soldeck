// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CloudTargetStateLocation } from '../packages/core/src';
import { ProjectAccessProvider, resetProjectAccessCache } from '../apps/web/src/components/project-access';
import { StateLocationPanel } from '../apps/web/src/components/workspace/state-location-panel';
import { accessAnswer, allBut, deniedReason, gatedReason, isBlocked } from './project-access-fixtures';

const observedAt = '2026-12-02T12:00:00.000Z';

const base: CloudTargetStateLocation = {
  cloudTargetId: 'target-1', projectId: 'example-project', bucket: null, source: null, previousBucket: null,
  ensuredAt: null, movedAt: null, error: null, move: null,
};

function stub(location: CloudTargetStateLocation, onMove?: (body: unknown) => CloudTargetStateLocation, granted?: string[]) {
  const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/access')) return Response.json(accessAnswer({ granted }));
    if (url.endsWith('/state-location/move') && init?.method === 'POST') {
      return Response.json(onMove?.(JSON.parse(String(init.body))) ?? location, { status: 202 });
    }
    if (url.endsWith('/state-location')) return Response.json(location);
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function renderPanel() {
  render(
    <ProjectAccessProvider cloudTargetId="target-1" project="Project">
      <StateLocationPanel targetId="target-1" projectId="example-project" disconnected={false} />
    </ProjectAccessProvider>,
  );
}

afterEach(() => {
  cleanup();
  resetProjectAccessCache();
  vi.unstubAllGlobals();
});

describe('StateLocationPanel', () => {
  it('shows a bucket inside the project', async () => {
    stub({ ...base, bucket: 'example-project-soldeck-state', source: 'project' });
    renderPanel();
    expect(await screen.findByText('In this project: gs://example-project-soldeck-state')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Move records to this project/ })).toBeNull();
    // Plain heading, no engine name (round 14).
    expect(screen.getByText("Soldeck's records bucket")).toBeTruthy();
    expect(screen.queryByText('OpenTofu state')).toBeNull();
  });

  it('offers the move for a legacy location and says the originals are kept', async () => {
    let sent: unknown;
    const fetchMock = stub({ ...base, bucket: 'shared-state', source: 'legacy' }, body => {
      sent = body;
      return {
        ...base, bucket: 'shared-state', source: 'legacy',
        move: { operationId: 'op-1', status: 'queued', errorMessage: null, createdAt: observedAt, completedAt: null },
      };
    });
    renderPanel();
    expect(await screen.findByText('Shared legacy bucket gs://shared-state')).toBeTruthy();
    expect(screen.getByText(/never deletes or changes them/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Move records to this project/ }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toMatch(/keeps the originals in the shared bucket\. It never deletes or changes them/);
    expect(dialog.textContent).toMatch(/Start those changes again/);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Move records' })); });

    expect(fetchMock).toHaveBeenCalledWith('/api/cloud-targets/target-1/state-location/move', expect.objectContaining({ method: 'POST' }));
    expect(sent).toEqual({ requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    await waitFor(() => expect(screen.getByText('Moving records…')).toBeTruthy());
  });

  it('disables the move with the exact reason when the Google account cannot create buckets', async () => {
    stub({ ...base, bucket: 'shared-state', source: 'legacy' }, undefined, allBut('storage.buckets.create'));
    renderPanel();
    const button = (await screen.findByText('Move records to this project')).closest('button')!;
    await waitFor(() => expect(gatedReason(button)).toBe(deniedReason('storage.buckets.create')));
    expect(isBlocked(button)).toBe(true);
  });

  it('explains a bucket that is not created yet, with no grant flow', async () => {
    stub({ ...base, error: { code: 'permission_denied', message: 'you@example.com is not allowed to create the state bucket.', at: observedAt } });
    renderPanel();
    expect(await screen.findByText('Not created yet')).toBeTruthy();
    // Stored worker wording is shown in plain words ("state bucket" becomes "records bucket").
    expect(screen.getByText(/is not allowed to create the records bucket/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Grant storage access/ })).toBeNull();
  });
});
