// @vitest-environment jsdom
// A change that waits for approval can be discarded from the page, and the page approves exactly the
// step it shows: each request carries the step and the token that came with that preview.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StructuralChange } from '../packages/core/src/index';

const { useWorkspaceMock } = vi.hoisted(() => ({ useWorkspaceMock: vi.fn() }));
vi.mock('@/components/workspace/workspace-context', () => ({ useWorkspace: useWorkspaceMock }));
vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({ useWorkspace: useWorkspaceMock }));

import { ConfirmationForm } from '../apps/web/src/components/workspace/live-activity';
import { liveItemFromChange, liveItemFromTeardown } from '../apps/web/src/components/workspace/model';
import type { EnvironmentTeardownRun } from '../packages/core/src/audit-teardown';

afterEach(() => { cleanup(); useWorkspaceMock.mockReset(); });

const TOKEN = '7d4f9c1e-2b3a-4c5d-8e6f-0a1b2c3d4e5f';
const change = (overrides: Partial<StructuralChange> = {}): StructuralChange => ({
  id: 'chg-1', organizationId: 'org', environmentId: 'env', resourceId: 'svc-1', action: 'plan_apply',
  status: 'awaiting_confirmation', diffSummary: { toAdd: 0, toChange: 1, toDestroy: 0 },
  planOutput: '~ Update Service checkout', confirmedAt: null, errorMessage: null, previewToken: TOKEN,
  createdAt: '2026-12-09T10:00:00Z', completedAt: null, ...overrides,
});
const lookup = () => ({ name: 'checkout', kind: 'service' as const });
const env = { name: 'dev', protectionTier: 'standard' as const, reviewChanges: true };

describe('a waiting change on the page', () => {
  it('carries the step and the token of the preview it shows', () => {
    expect(liveItemFromChange(change(), lookup, env).confirmation?.approval).toEqual({ step: 'change', previewToken: TOKEN });
    expect(liveItemFromChange(change({ awaitingSetup: true }), lookup, env).confirmation?.approval)
      .toEqual({ step: 'records_bucket', previewToken: TOKEN });
  });

  it('can be discarded, which says that nothing changes in Google Cloud', async () => {
    const discardLiveItem = vi.fn(async () => undefined);
    const confirmLiveItem = vi.fn(async () => undefined);
    useWorkspaceMock.mockReturnValue({ discardLiveItem, confirmLiveItem });
    const item = liveItemFromChange(change(), lookup, env);
    render(<ConfirmationForm item={item} />);
    expect(screen.getByText(/Nothing changes in Google Cloud, and the environment is free for other changes/)).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Discard this change' })); });
    expect(discardLiveItem).toHaveBeenCalledWith(item);
    expect(confirmLiveItem).not.toHaveBeenCalled();
  });

  it('shows a discarded change as stopped, not waiting', () => {
    const item = liveItemFromChange(change({ status: 'discarded', previewToken: null, completedAt: '2026-12-09T10:05:00Z' }), lookup, env);
    expect(item.phase).not.toBe('needs_confirmation');
    expect(item.confirmation ?? null).toBeNull();
    expect(item.statusLabel).toBe('Discarded');
  });

  it('offers to discard a waiting teardown with the destroy preview it shows', async () => {
    const run: EnvironmentTeardownRun = {
      id: 'td-1', organizationId: 'org', environmentId: 'env', status: 'awaiting_confirmation', planRef: 'plan-1',
      planDigest: 'digest-1', confirmedPlanDigest: null, recoveryReason: null, destroyPreview: 'Saved destroy plan',
      postAuditItems: [], remainingBillableCount: 0, errorMessage: null, createdAt: '2026-12-09T10:00:00Z', completedAt: null,
    };
    const discardLiveItem = vi.fn(async () => undefined);
    useWorkspaceMock.mockReturnValue({ discardLiveItem, confirmLiveItem: vi.fn() });
    const item = liveItemFromTeardown(run, { name: 'dev', protectionTier: 'standard' });
    expect(item.confirmation?.planDigest).toBe('digest-1');
    render(<ConfirmationForm item={item} />);
    expect(screen.getByText(/Nothing is destroyed, and the environment is free for other changes/)).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Discard this teardown' })); });
    expect(discardLiveItem).toHaveBeenCalledWith(item);
    const ended = liveItemFromTeardown({ ...run, status: 'discarded', completedAt: '2026-12-09T10:05:00Z' }, { name: 'dev', protectionTier: 'standard' });
    expect(ended).toMatchObject({ statusLabel: 'Discarded', phase: 'succeeded', confirmation: null });
  });
});
