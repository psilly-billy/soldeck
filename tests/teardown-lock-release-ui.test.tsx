// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EnvironmentTeardownRun } from '../packages/core/src/audit-teardown';
import { TeardownRecoveryControls } from '../apps/web/src/components/workspace/danger-zone';

const refresh = vi.fn(async () => {});
vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({
  useWorkspace: () => ({ environment: { id: 'env-1', name: 'staging' }, protectedEnvironment: false, refresh }),
}));

const LOCK_ID = '1797311077271413';
/** A teardown that stopped on OpenTofu's lock on the records, as the worker words it. */
const run: EnvironmentTeardownRun = {
  id: 'teardown-1', organizationId: 'org-1', environmentId: 'env-1', status: 'recovery_required',
  recoveryReason: `The OpenTofu backend lock is held. OpenTofu on another computer took it for an apply at 2026-12-09 14:01 UTC; its lock ID is ${LOCK_ID}. `
    + 'Soldeck removes a lock by itself only when it can prove that the program that took it has stopped.',
  destroyPreview: null, postAuditItems: [], remainingBillableCount: 0, errorMessage: null, createdAt: '2026-12-09', completedAt: null,
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('a teardown that stopped on a lock Soldeck could not prove free', () => {
  it('offers "Release the lock and check again", which sends the lock ID after the tick', async () => {
    const fetchMock = vi.fn(async (_input: string | URL, _init?: RequestInit) => Response.json({}));
    vi.stubGlobal('fetch', fetchMock);
    render(<TeardownRecoveryControls run={run} />);
    const release = screen.getByRole('button', { name: 'Release the lock and check again' }) as HTMLButtonElement;
    expect(release.disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox'));
    expect(release.disabled).toBe(false);
    await act(async () => { fireEvent.click(release); });
    expect(String(fetchMock.mock.calls[0]![0])).toBe('/api/teardowns/teardown-1/reconcile');
    // No confirmed saved plan: the teardown is prepared again once the lock is gone.
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]!.body))).toEqual({ action: 'replan', releaseLockId: LOCK_ID });
  });

  it('offers no release for a teardown that stopped for another reason', () => {
    render(<TeardownRecoveryControls run={{ ...run, recoveryReason: 'OpenTofu could not reach Google Cloud.' }} />);
    expect(screen.queryByRole('button', { name: 'Release the lock and check again' })).toBeNull();
  });

  it('names the recheck as every other recovery does', () => {
    render(<TeardownRecoveryControls run={run} />);
    expect(screen.getByRole('button', { name: 'Check again and continue' })).toBeTruthy();
    expect(screen.queryByText(/resume cost scan/i)).toBeNull();
  });
});

describe('a teardown that finishes by itself while Google holds its network', () => {
  it('shows as "Finishing teardown", in progress, not as a failure that needs the user', async () => {
    const { liveItemFromTeardown } = await import('../apps/web/src/components/workspace/model');
    const { teardownFinishingReason } = await import('../packages/core/src/audit-teardown');
    const finishing = { ...run, recoveryReason: teardownFinishingReason(new Date('2026-12-18T15:40:00Z')) };
    expect(finishing.recoveryReason).toBe('Everything in this teardown that costs money is deleted. Only its private network is left, '
      + 'which is free: Google Cloud keeps an address of the deleted Cloud Run service in it for up to about two hours. Soldeck deletes '
      + 'the network by itself once Google lets go of it, trying again every 10 minutes until about 15:40 UTC while Soldeck runs. '
      + 'You do not need to do anything.');
    expect(liveItemFromTeardown(finishing, { name: 'staging', protectionTier: 'standard' })).toMatchObject({
      statusLabel: 'Finishing teardown', phase: 'active', tone: 'progress', errorMessage: null,
    });
    expect(liveItemFromTeardown(run, { name: 'staging', protectionTier: 'standard' })).toMatchObject({
      statusLabel: 'Needs recovery', phase: 'needs_confirmation',
    });
  });
});
