// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_PROJECT_BUDGETS } from '../packages/core/src/budget-alerts';
import type { BillingBudget, CloudTargetBilling } from '../packages/core/src/billing';
import { gatedReason, isBlocked } from './project-access-fixtures';

const { useWorkspaceMock, useIamMock } = vi.hoisted(() => ({
  useWorkspaceMock: vi.fn(),
  useIamMock: vi.fn(),
}));

vi.mock('@/components/workspace/workspace-context', () => ({
  useWorkspace: useWorkspaceMock,
}));

vi.mock('@/components/workspace/iam-context', () => ({
  useIam: useIamMock,
}));

import { BillingTab } from '../apps/web/src/components/workspace/billing-tab';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function makeBudget(overrides: Partial<BillingBudget> = {}): BillingBudget {
  return {
    name: 'billingAccounts/0123-4567/budgets/b1',
    displayName: 'Monthly Guardrail',
    scope: 'project',
    amount: { type: 'specified', money: { currency: 'USD', amount: '50.00' } },
    period: { type: 'calendar', calendarPeriod: 'MONTH' },
    thresholds: [
      { thresholdPercent: 0.5, spendBasis: 'CURRENT_SPEND' },
      { thresholdPercent: 0.9, spendBasis: 'CURRENT_SPEND' },
      { thresholdPercent: 1, spendBasis: 'FORECASTED_SPEND' },
    ],
    filterSummary: {
      projects: ['projects/example-project'],
      services: [],
      subaccounts: [],
      creditTypes: [],
      creditTypesTreatment: null,
      labels: {},
      resourceAncestors: [],
    },
    consoleUrl: 'https://console.cloud.google.com/billing/0123-4567/budgets',
    etag: 'etag-1',
    emailProjectOwners: false,
    editable: true,
    deletable: true,
    ...overrides,
  };
}

function makeBilling(overrides: Partial<CloudTargetBilling> = {}): CloudTargetBilling {
  return {
    cloudTargetId: 'target-1',
    connection: {
      status: 'available',
      data: {
        billingEnabled: true,
        billingAccountName: 'billingAccounts/0123-4567',
        consoleUrl: 'https://console.cloud.google.com/billing',
      },
      stale: false,
      observedAt: '2026-12-02T12:00:00.000Z',
    },
    budgets: {
      status: 'available',
      data: [makeBudget()],
      stale: false,
      observedAt: '2026-12-02T12:00:00.000Z',
    },
    attemptedAt: '2026-12-02T12:00:00.000Z',
    nextRefreshAt: null,
    budgetAccess: { canCreate: true, canUpdate: true, canDelete: true, currency: 'USD' },
    ...overrides,
  };
}

// The dialog mounts lazily; a loaded CI machine can take longer than the default second.
const SLOW_MACHINE = { timeout: 10_000 };

function setupMocks(notify = vi.fn()) {
  useIamMock.mockReturnValue({ iam: null, reload: vi.fn(() => Promise.resolve()) });
  useWorkspaceMock.mockReturnValue({
    target: { id: 'target-1', projectId: 'example-project' },
    audits: [],
    auditing: false,
    runAudit: vi.fn(),
    setTab: vi.fn(),
    notify,
  });
  return notify;
}

describe('Budget alerts UI', () => {
  it('gates New budget alert for missing permission, unlinked billing, project limit, and keeps unknown access enabled', async () => {
    setupMocks();

    // 1. Missing Billing Account Costs Manager permission
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(makeBilling({
      budgetAccess: { canCreate: false, canUpdate: false, canDelete: false, currency: 'USD' },
    }))));
    const view = render(<BillingTab />);
    const newBtn = await screen.findByRole('button', { name: 'New budget alert' });
    expect(isBlocked(newBtn)).toBe(true);
    expect(gatedReason(newBtn)).toBe(
      "Your Google account needs the Billing Account Costs Manager role on this project's billing account.",
    );
    const editBtn = screen.getByRole('button', { name: 'Edit Monthly Guardrail' });
    const deleteBtn = screen.getByRole('button', { name: 'Delete Monthly Guardrail' });
    expect(isBlocked(editBtn)).toBe(true);
    expect(isBlocked(deleteBtn)).toBe(true);
    expect(gatedReason(editBtn)).toBe(
      "Your Google account needs the Billing Account Costs Manager role on this project's billing account.",
    );
    view.unmount();

    // 2. Unlinked billing account
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(makeBilling({
      connection: {
        status: 'unlinked',
        data: { billingEnabled: false, billingAccountName: null, consoleUrl: 'https://console.cloud.google.com/billing' },
        stale: false,
        observedAt: '2026-12-02T12:00:00.000Z',
      },
      budgets: { status: 'unlinked', data: null, stale: false, observedAt: '2026-12-02T12:00:00.000Z' },
      budgetAccess: null,
    }))));
    const view2 = render(<BillingTab />);
    const unlinkedBtn = await screen.findByRole('button', { name: 'New budget alert' });
    expect(isBlocked(unlinkedBtn)).toBe(true);
    expect(gatedReason(unlinkedBtn)).toMatch(/no billing account linked/i);
    view2.unmount();

    // 3. Project budget limit reached
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(makeBilling({
      budgets: {
        status: 'available',
        data: Array.from({ length: MAX_PROJECT_BUDGETS }, (_, index) =>
          makeBudget({ name: `billingAccounts/0123-4567/budgets/b${index}`, displayName: `Budget ${index + 1}` })),
        stale: false,
        observedAt: '2026-12-02T12:00:00.000Z',
      },
    }))));
    const view3 = render(<BillingTab />);
    const limitBtn = await screen.findByRole('button', { name: 'New budget alert' });
    expect(isBlocked(limitBtn)).toBe(true);
    expect(gatedReason(limitBtn)).toContain(`already has ${MAX_PROJECT_BUDGETS} budgets`);
    view3.unmount();

    // 4. Unknown budgetAccess stays enabled
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(makeBilling({ budgetAccess: null }))));
    render(<BillingTab />);
    const unknownBtn = await screen.findByRole('button', { name: 'New budget alert' });
    expect(isBlocked(unknownBtn)).toBe(false);
    expect(gatedReason(unknownBtn)).toBeNull();
  });

  it('creates a budget alert with the exact contract body and updates the list without an extra fetch', async () => {
    const notify = setupMocks();
    const initialBilling = makeBilling({
      budgets: { status: 'available', data: [], stale: false, observedAt: '2026-12-02T12:00:00.000Z' },
    });
    const createdBudget = makeBudget({
      name: 'billingAccounts/0123-4567/budgets/new-1',
      displayName: 'example-project monthly budget',
      amount: { type: 'specified', money: { currency: 'USD', amount: '50.00' } },
      thresholds: [
        { thresholdPercent: 0.5, spendBasis: 'CURRENT_SPEND' },
        { thresholdPercent: 0.9, spendBasis: 'CURRENT_SPEND' },
        { thresholdPercent: 1, spendBasis: 'FORECASTED_SPEND' },
      ],
      emailProjectOwners: true,
    });
    const updatedBilling = makeBilling({
      budgets: { status: 'available', data: [createdBudget], stale: false, observedAt: '2026-12-02T12:05:00.000Z' },
    });

    const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url.endsWith('/billing/budgets') && init?.method === 'POST') {
        return Response.json({ budget: createdBudget, billing: updatedBilling }, { status: 201 });
      }
      return Response.json(initialBilling);
    }));

    render(<BillingTab />);
    expect(await screen.findByText(/No budget alerts apply to this project yet/i)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'New budget alert' }));
    const dialog = await screen.findByRole('dialog', {}, SLOW_MACHINE);

    const nameInput = within(dialog).getByLabelText(/Budget name/i) as HTMLInputElement;
    expect(nameInput.placeholder).toBe('example-project monthly budget');

    const amountInput = within(dialog).getByLabelText(/Monthly amount \(USD\)/i);
    fireEvent.change(amountInput, { target: { value: '50' } });

    // Live preview lines appear for the default levels.
    expect(within(dialog).getByText('50% = $25.00')).toBeTruthy();
    expect(within(dialog).getByText('90% = $45.00')).toBeTruthy();
    expect(within(dialog).getByText('100% = $50.00')).toBeTruthy();

    // Switch the 3rd level (100%) to Forecast spend and tick emailProjectOwners.
    fireEvent.change(within(dialog).getByLabelText('Alert level 3 spend type'), { target: { value: 'forecast' } });
    fireEvent.click(within(dialog).getByLabelText(/Also email the project's owners/i));

    const saveBtn = within(dialog).getByRole('button', { name: 'Save budget alert' });
    expect(isBlocked(saveBtn)).toBe(false);
    await act(async () => {
      fireEvent.click(saveBtn);
    });

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    // Exactly 1 GET on load + 1 POST on save; no extra GET after save.
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual({
      url: '/api/cloud-targets/target-1/billing/budgets',
      method: 'POST',
      body: {
        amount: 50,
        thresholds: [
          { percent: 50, forecast: false },
          { percent: 90, forecast: false },
          { percent: 100, forecast: true },
        ],
        emailProjectOwners: true,
      },
    });
    expect(screen.getByText('example-project monthly budget')).toBeTruthy();
    expect(screen.getByText('Also emails project owners')).toBeTruthy();
    expect(notify).toHaveBeenCalledWith({
      tone: 'success',
      title: 'Created budget alert "example-project monthly budget".',
    });
  });

  it('pre-fills edit, disables Save with "Nothing changed" until edited, and sends name + etag on PATCH', async () => {
    setupMocks();
    const initialBudget = makeBudget({
      displayName: 'Monthly Guardrail',
      amount: { type: 'specified', money: { currency: 'USD', amount: '50.00' } },
      etag: 'etag-42',
      emailProjectOwners: true,
    });
    const editedBudget = makeBudget({
      displayName: 'Updated Guardrail',
      amount: { type: 'specified', money: { currency: 'USD', amount: '120.00' } },
      etag: 'etag-43',
      emailProjectOwners: true,
    });

    const patchBodies: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/billing/budgets') && init?.method === 'PATCH') {
        patchBodies.push(JSON.parse(String(init.body)));
        return Response.json({
          budget: editedBudget,
          billing: makeBilling({
            budgets: { status: 'available', data: [editedBudget], stale: false, observedAt: '2026-12-02T12:10:00.000Z' },
          }),
        });
      }
      return Response.json(makeBilling({
        budgets: { status: 'available', data: [initialBudget], stale: false, observedAt: '2026-12-02T12:00:00.000Z' },
      }));
    }));

    render(<BillingTab />);
    const editBtn = await screen.findByRole('button', { name: 'Edit Monthly Guardrail' });
    fireEvent.click(editBtn);

    const dialog = await screen.findByRole('dialog', {}, SLOW_MACHINE);
    const nameInput = within(dialog).getByLabelText(/Budget name/i) as HTMLInputElement;
    const amountInput = within(dialog).getByLabelText(/Monthly amount \(USD\)/i) as HTMLInputElement;
    const ownersCheckbox = within(dialog).getByLabelText(/Also email the project's owners/i) as HTMLInputElement;
    expect(nameInput.value).toBe('Monthly Guardrail');
    expect(amountInput.value).toBe('50.00');
    expect(ownersCheckbox.checked).toBe(true);

    const saveBtn = within(dialog).getByRole('button', { name: 'Save changes' });
    expect(isBlocked(saveBtn)).toBe(true);
    expect(gatedReason(saveBtn)).toBe('Nothing changed');

    fireEvent.change(nameInput, { target: { value: 'Updated Guardrail' } });
    fireEvent.change(amountInput, { target: { value: '120' } });
    const enabledSaveBtn = within(dialog).getByRole('button', { name: 'Save changes' });
    expect(isBlocked(enabledSaveBtn)).toBe(false);

    await act(async () => {
      fireEvent.click(enabledSaveBtn);
    });

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(patchBodies).toEqual([{
      name: 'billingAccounts/0123-4567/budgets/b1',
      etag: 'etag-42',
      displayName: 'Updated Guardrail',
      amount: 120,
      thresholds: [
        { percent: 50, forecast: false },
        { percent: 90, forecast: false },
        { percent: 100, forecast: true },
      ],
      emailProjectOwners: true,
    }]);
    expect(screen.getByText('Updated Guardrail')).toBeTruthy();
    expect(screen.getByText('$120.00 USD')).toBeTruthy();
  });

  it('keeps Edit and Delete visible but disabled with a plain reason for non-editable budgets', async () => {
    setupMocks();
    const sharedBudget = makeBudget({
      name: 'billingAccounts/0123-4567/budgets/shared',
      displayName: 'Org Wide Budget',
      scope: 'billing_account',
      editable: false,
      deletable: false,
    });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(makeBilling({
      budgets: { status: 'available', data: [sharedBudget], stale: false, observedAt: '2026-12-02T12:00:00.000Z' },
    }))));

    render(<BillingTab />);
    expect(await screen.findByText('Org Wide Budget')).toBeTruthy();

    const editBtn = screen.getByRole('button', { name: 'Edit Org Wide Budget' });
    const deleteBtn = screen.getByRole('button', { name: 'Delete Org Wide Budget' });
    expect(isBlocked(editBtn)).toBe(true);
    expect(gatedReason(editBtn)).toMatch(/covers more than this project/i);
    expect(isBlocked(deleteBtn)).toBe(true);
    expect(gatedReason(deleteBtn)).toMatch(/covers more than this project/i);
    expect(screen.getByRole('link', { name: /Budgets Console/ })).toBeTruthy();
  });

  it('confirms deletion in a dialog naming the budget and sends DELETE with { name }', async () => {
    setupMocks();
    const deleteBodies: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/billing/budgets') && init?.method === 'DELETE') {
        deleteBodies.push(JSON.parse(String(init.body)));
        return Response.json({
          budget: null,
          billing: makeBilling({
            budgets: { status: 'available', data: [], stale: false, observedAt: '2026-12-02T12:15:00.000Z' },
          }),
        });
      }
      return Response.json(makeBilling());
    }));

    render(<BillingTab />);
    const deleteBtn = await screen.findByRole('button', { name: 'Delete Monthly Guardrail' });
    fireEvent.click(deleteBtn);

    const dialog = await screen.findByRole('dialog', {}, SLOW_MACHINE);
    expect(within(dialog).getByText('Delete the budget alert Monthly Guardrail?')).toBeTruthy();
    expect(within(dialog).getByText('Google stops sending its alerts. Spending is not affected.')).toBeTruthy();

    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Delete budget alert' }));
    });

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(deleteBodies).toEqual([{ name: 'billingAccounts/0123-4567/budgets/b1' }]);
    expect(screen.queryByText('Monthly Guardrail')).toBeNull();
    expect(screen.getByText(/No budget alerts apply to this project yet/i)).toBeTruthy();
  });

  it('keeps the dialog open and shows the server error and guidance when a request fails', async () => {
    setupMocks();
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/billing/budgets') && init?.method === 'POST') {
        return Response.json({
          error: 'Google Cloud did not let your account change budgets on this billing account.',
          code: 'permission_denied',
          guidance: {
            message: 'Your Google account needs the Billing Account Costs Manager role (roles/billing.costsManager) on the billing account this project uses.',
            roles: ['roles/billing.costsManager'],
          },
        }, { status: 403 });
      }
      return Response.json(makeBilling({ budgetAccess: null }));
    }));

    render(<BillingTab />);
    fireEvent.click(await screen.findByRole('button', { name: 'New budget alert' }));
    const dialog = await screen.findByRole('dialog', {}, SLOW_MACHINE);

    fireEvent.change(within(dialog).getByLabelText(/Monthly amount/i), { target: { value: '25' } });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Save budget alert' }));
    });

    // Dialog stays open and shows both the error and the guidance message.
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(await within(dialog).findByText('Google Cloud did not let your account change budgets on this billing account.')).toBeTruthy();
    expect(within(dialog).getByText(/Billing Account Costs Manager role/)).toBeTruthy();
  });

  it('shows form validation messages for amount, duplicate level, and too many levels, and restores focus on close', async () => {
    setupMocks();
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(makeBilling({
      budgetAccess: { canCreate: true, canUpdate: true, canDelete: true, currency: null },
      budgets: { status: 'available', data: [], stale: false, observedAt: '2026-12-02T12:00:00.000Z' },
    }))));

    render(<BillingTab />);
    const openBtn = await screen.findByRole('button', { name: 'New budget alert' });
    fireEvent.click(openBtn);
    const dialog = await screen.findByRole('dialog', {}, SLOW_MACHINE);

    // Currency unknown -> explains billing account currency.
    expect(within(dialog).getByText(/in your billing account's currency/i)).toBeTruthy();

    // Invalid amount -> error tied to the field via aria-invalid and aria-describedby.
    const amountInput = within(dialog).getByLabelText('Monthly amount');
    fireEvent.change(amountInput, { target: { value: '12.345' } });
    const decimalsAlert = within(dialog).getByRole('alert');
    expect(decimalsAlert.textContent).toBe('A budget amount can have at most 2 decimals.');
    expect(amountInput.getAttribute('aria-invalid')).toBe('true');
    expect(amountInput.getAttribute('aria-describedby')).toContain(decimalsAlert.id);

    fireEvent.change(amountInput, { target: { value: '0' } });
    expect(within(dialog).getByRole('alert').textContent).toBe('Enter a budget amount greater than 0.');

    fireEvent.change(amountInput, { target: { value: '100' } });
    expect(amountInput.getAttribute('aria-invalid')).toBeNull();

    // Duplicate level -> error shown and Save explains it.
    const secondPercent = within(dialog).getByLabelText('Alert level 2 percent');
    fireEvent.change(secondPercent, { target: { value: '50' } });
    const duplicateAlert = within(dialog).getByRole('alert');
    expect(duplicateAlert.textContent).toBe('The alert level 50% is there twice.');
    expect(secondPercent.getAttribute('aria-invalid')).toBe('true');
    expect(secondPercent.getAttribute('aria-describedby')).toBe(duplicateAlert.id);
    const saveBtn = within(dialog).getByRole('button', { name: 'Save budget alert' });
    expect(isBlocked(saveBtn)).toBe(true);
    expect(gatedReason(saveBtn)).toBe('The alert level 50% is there twice.');

    // Fix duplicate, then add up to the max (5 levels) -> Add alert level disables with the limit message.
    fireEvent.change(secondPercent, { target: { value: '90' } });
    const addLevelBtn = within(dialog).getByRole('button', { name: 'Add alert level' });
    fireEvent.click(addLevelBtn);
    fireEvent.click(addLevelBtn);
    const addLevelAtLimit = within(dialog).getByRole('button', { name: 'Add alert level' });
    expect(isBlocked(addLevelAtLimit)).toBe(true);
    expect(gatedReason(addLevelAtLimit)).toBe('A budget can have at most 5 alert levels.');

    // Closing the dialog returns focus to the opening button.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(openBtn));
  });
});
