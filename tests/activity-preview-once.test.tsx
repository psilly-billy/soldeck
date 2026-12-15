// @vitest-environment jsdom
/**
 * One rule: an item waiting for the person is shown in full (preview and buttons) exactly once on
 * every page and in every view mode. The live bar above the tabs shows only a summary of an item
 * the page already shows in full below it (the "In progress" list on the Activity tab, also with
 * "Show each step separately" on, or a resource page's open Activity panel), and the full card of
 * every other waiting item.
 */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type React from 'react';
import { liveItemFromOperation } from '../apps/web/src/components/workspace/model';

const { useWorkspaceMock } = vi.hoisted(() => ({ useWorkspaceMock: vi.fn() }));
vi.mock('@/components/workspace/workspace-context', () => ({ useWorkspace: useWorkspaceMock }));
vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({ useWorkspace: useWorkspaceMock }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock('../apps/web/node_modules/next/navigation.js', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));

import { ActivityTab } from '../apps/web/src/components/workspace/activity-tab';
import { LiveActivityBar } from '../apps/web/src/components/workspace/live-activity';
import { ResourceActivityFocus } from '../apps/web/src/components/resource-detail/resource-workspace';
import { resetInspectorForTests } from '../apps/web/src/components/activity/use-inspector';
import { ShownInFullProvider } from '../apps/web/src/components/workspace/shown-in-full';

type Operation = import('../packages/core/src/operations').OperationRecord;

const PREVIEW = 'Restore backup b-1 over orders-db';

const operation = {
  id: '00000000-0000-4000-8000-0000000000a1',
  organizationId: 'org-1',
  operationType: 'db_restore',
  ownership: 'managed',
  resourceId: 'db-1',
  resourceName: 'orders-db',
  cloudTargetId: 'ct-1',
  applicationId: 'app-1',
  environmentId: 'env-1',
  targetEnvironmentName: 'production',
  status: 'awaiting_confirmation',
  previewSummary: PREVIEW,
  parameters: { confirmationEnvironmentName: 'production' },
  logs: [],
  exitCode: null,
  result: null,
  errorMessage: null,
  confirmedAt: null,
  createdAt: '2026-12-03T11:00:00.000Z',
  completedAt: null,
} as unknown as Operation;

const waiting = liveItemFromOperation(operation, 'production');

const SECOND_PREVIEW = 'Restore backup b-2 over users-db';
const second = liveItemFromOperation({
  ...operation,
  id: '00000000-0000-4000-8000-0000000000a2',
  resourceId: 'db-2',
  resourceName: 'users-db',
  previewSummary: SECOND_PREVIEW,
  createdAt: '2026-12-03T11:05:00.000Z',
} as unknown as Operation, 'production');

function workspace(overrides: Record<string, unknown> = {}) {
  return {
    target: { id: 'ct-1', projectId: 'alpha-prod', displayName: 'Alpha Prod' },
    environment: { id: 'env-1', name: 'production', protectionTier: 'standard' },
    liveItems: [waiting], activeItems: [waiting], auditEntries: [], activityFocus: null,
    refresh: vi.fn(async () => undefined), openActivity: vi.fn(), changes: [],
    confirmLiveItem: vi.fn(), discardLiveItem: vi.fn(), deployments: [], deploymentProtectionNames: {},
    protectedEnvironment: false, managed: [], resourceName: () => undefined, scope: 'environment',
    tab: 'overview', ...overrides,
  };
}

function countPreview(text = PREVIEW): number {
  return screen.queryAllByText(text).length;
}

function confirmButtons(): number {
  return screen.queryAllByRole('button', { name: 'Confirm Operation' }).length;
}

/** Nothing that shows a preview is hidden at narrow widths (no `hidden` class above it). */
function expectNotHiddenAtAnyWidth(text: string) {
  for (const node of screen.queryAllByText(text)) {
    for (let parent: HTMLElement | null = node; parent; parent = parent.parentElement) {
      expect(parent.className.toString().split(/\s+/)).not.toContain('hidden');
    }
  }
}

function renderInWorkspace(ui: React.ReactElement) {
  return render(ui, { wrapper: ShownInFullProvider });
}

async function toggleRaw() {
  await act(async () => { fireEvent.click(screen.getByLabelText('Show each step separately')); });
}

beforeEach(() => {
  resetInspectorForTests();
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ events: [], nextCursor: null })));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('a waiting item is shown in full exactly once on every page', () => {
  it('on another tab, the live bar shows the preview and the approval form', () => {
    useWorkspaceMock.mockReturnValue(workspace({ tab: 'overview' }));
    renderInWorkspace(<LiveActivityBar />);
    expect(countPreview()).toBe(1);
    expect(confirmButtons()).toBe(1);
    expectNotHiddenAtAnyWidth(PREVIEW);
  });

  it('without anything reporting what the page shows, the bar shows the item in full (never hidden)', () => {
    useWorkspaceMock.mockReturnValue(workspace({ tab: 'activity' }));
    render(<LiveActivityBar />);
    expect(countPreview()).toBe(1);
    expect(confirmButtons()).toBe(1);
  });

  it('on the Activity tab, the preview and buttons appear only under "In progress"', async () => {
    window.history.replaceState(null, '', '/projects/ct-1/environments/env-1?tab=activity');
    const value = workspace({ tab: 'activity' });
    useWorkspaceMock.mockReturnValue(value);
    await act(async () => {
      renderInWorkspace(<><LiveActivityBar /><ActivityTab /></>);
    });
    expect(countPreview()).toBe(1);
    expect(confirmButtons()).toBe(1);
    expectNotHiddenAtAnyWidth(PREVIEW);
    const inProgress = screen.getByRole('region', { name: 'In progress' });
    expect(within(inProgress).getByText(PREVIEW)).toBeTruthy();
    // The bar still says something waits, and points below.
    const bar = screen.getByRole('region', { name: 'Live activity' });
    expect(within(bar).getByText('Restore Database orders-db')).toBeTruthy();
    fireEvent.click(within(bar).getByRole('button', { name: 'Review below' }));
    expect(value.openActivity).toHaveBeenCalledWith({ itemId: waiting.id });
  });

  it('on the Activity tab with "Show each step separately" on, the item is still shown once, with its buttons', async () => {
    window.history.replaceState(null, '', '/projects/ct-1/environments/env-1?tab=activity');
    useWorkspaceMock.mockReturnValue(workspace({ tab: 'activity' }));
    await act(async () => {
      renderInWorkspace(<><LiveActivityBar /><ActivityTab /></>);
    });
    await toggleRaw();
    expect(screen.getByLabelText('Show each step separately')).toHaveProperty('checked', true);
    expect(countPreview()).toBe(1);
    expect(confirmButtons()).toBe(1);
    expect(within(screen.getByRole('region', { name: 'In progress' })).getByText(PREVIEW)).toBeTruthy();
    await toggleRaw();
    expect(countPreview()).toBe(1);
    expect(confirmButtons()).toBe(1);
  });

  it('on the Activity tab with a filter that hides the item, the bar shows it in full', async () => {
    window.history.replaceState(null, '', '/projects/ct-1/environments/env-1?tab=activity&category=sync');
    useWorkspaceMock.mockReturnValue(workspace({ tab: 'activity' }));
    await act(async () => {
      renderInWorkspace(<><LiveActivityBar /><ActivityTab /></>);
    });
    expect(screen.queryByRole('region', { name: 'In progress' })).toBeNull();
    expect(countPreview()).toBe(1);
    expect(confirmButtons()).toBe(1);
    expect(within(screen.getByRole('region', { name: 'Live activity' })).getByText(PREVIEW)).toBeTruthy();
  });

  it('a request to show an item clears an Activity filter that would hide it', async () => {
    window.history.replaceState(null, '', '/projects/ct-1/environments/env-1?tab=activity&category=sync');
    const value = workspace({ tab: 'activity' });
    useWorkspaceMock.mockReturnValue(value);
    const view = renderInWorkspace(<ActivityTab />);
    await act(async () => {});
    expect(screen.queryByRole('region', { name: 'In progress' })).toBeNull();
    useWorkspaceMock.mockReturnValue({ ...value, activityFocus: { itemId: waiting.id, nonce: 1 } });
    await act(async () => { view.rerender(<ActivityTab />); });
    const inProgress = screen.getByRole('region', { name: 'In progress' });
    expect(within(inProgress).getByText(PREVIEW)).toBeTruthy();
  });

  it('"Review below" opens a card the person collapsed again', async () => {
    window.history.replaceState(null, '', '/projects/ct-1/environments/env-1?tab=activity');
    const value = workspace({ tab: 'activity', activityFocus: { itemId: waiting.id, nonce: 1 } });
    useWorkspaceMock.mockReturnValue(value);
    let view!: ReturnType<typeof render>;
    await act(async () => { view = renderInWorkspace(<><LiveActivityBar /><ActivityTab /></>); });
    expect(confirmButtons()).toBe(1);
    const inProgress = screen.getByRole('region', { name: 'In progress' });
    await act(async () => { fireEvent.click(within(inProgress).getAllByRole('button', { expanded: true })[0]!); });
    expect(confirmButtons()).toBe(0);
    useWorkspaceMock.mockReturnValue({ ...value, activityFocus: { itemId: waiting.id, nonce: 2 } });
    await act(async () => { view.rerender(<><LiveActivityBar /><ActivityTab /></>); });
    expect(confirmButtons()).toBe(1);
    expect(countPreview()).toBe(1);
  });

  it('two waiting items: each is shown in full once, on another tab and on the Activity tab (both view modes)', async () => {
    const items = [waiting, second];
    useWorkspaceMock.mockReturnValue(workspace({ tab: 'overview', liveItems: items, activeItems: items }));
    const view = renderInWorkspace(<LiveActivityBar />);
    expect(countPreview()).toBe(1);
    expect(countPreview(SECOND_PREVIEW)).toBe(1);
    expect(confirmButtons()).toBe(2);
    view.unmount();

    window.history.replaceState(null, '', '/projects/ct-1/environments/env-1?tab=activity');
    useWorkspaceMock.mockReturnValue(workspace({ tab: 'activity', liveItems: items, activeItems: items }));
    await act(async () => { renderInWorkspace(<><LiveActivityBar /><ActivityTab /></>); });
    expect(countPreview()).toBe(1);
    expect(countPreview(SECOND_PREVIEW)).toBe(1);
    expect(confirmButtons()).toBe(2);
    await toggleRaw();
    expect(countPreview()).toBe(1);
    expect(countPreview(SECOND_PREVIEW)).toBe(1);
    expect(confirmButtons()).toBe(2);
  });

  it('on a resource page, the item its Activity panel shows is a summary in the bar', async () => {
    useWorkspaceMock.mockReturnValue(workspace({ activityFocus: { itemId: waiting.id, nonce: 1 } }));
    await act(async () => {
      renderInWorkspace(<><LiveActivityBar resourceId="db-1" /><ResourceActivityFocus activityHref="/activity" /></>);
    });
    expect(countPreview()).toBe(1);
    expect(confirmButtons()).toBe(1);
    expect(within(screen.getByRole('region', { name: 'Activity for this resource' })).getByText(PREVIEW)).toBeTruthy();
    expectNotHiddenAtAnyWidth(PREVIEW);
  });

  it('on a resource page, closing the Activity panel brings the full card back to the bar', async () => {
    useWorkspaceMock.mockReturnValue(workspace({ activityFocus: { itemId: waiting.id, nonce: 1 } }));
    await act(async () => {
      renderInWorkspace(<><LiveActivityBar resourceId="db-1" /><ResourceActivityFocus activityHref="/activity" /></>);
    });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Close activity' })); });
    expect(screen.queryByRole('region', { name: 'Activity for this resource' })).toBeNull();
    expect(countPreview()).toBe(1);
    expect(confirmButtons()).toBe(1);
    expect(within(screen.getByRole('region', { name: 'Live activity' })).getByText(PREVIEW)).toBeTruthy();
  });

  it('on a resource page with no panel open, the bar shows the item in full', async () => {
    useWorkspaceMock.mockReturnValue(workspace());
    await act(async () => {
      renderInWorkspace(<><LiveActivityBar resourceId="db-1" /><ResourceActivityFocus activityHref="/activity" /></>);
    });
    expect(countPreview()).toBe(1);
    expect(confirmButtons()).toBe(1);
  });
});
