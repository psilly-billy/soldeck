'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowUpRight, Plus } from 'lucide-react';
import type { BillingApiError, BillingBudget, CloudTargetBilling } from '@soldeck/core';
import { GoogleAccountNote, useConsoleHref } from '@/components/google-account';
import { RelativeTime } from '@/components/relative-time';
import { GatedButton } from '@/components/ui/gated-button';
import {
  budgetFilterTags, budgetPeriodLabel, budgetScopeLabel, formatDecimalMoney, type BudgetMutationResponse,
} from './billing-model';
import {
  createBudgetGateReason, deleteBudgetGateReason, editBudgetGateReason, resolveBudgetCurrency,
} from './budget-alert-model';
import { BudgetAlertDialog, DeleteBudgetAlertDialog } from './budget-alert-dialog';
import { InlineAlert, Panel, StatusPill } from './primitives';
import { useWorkspace } from './workspace-context';

export function ConfiguredBudgetsPanel({
  targetId,
  projectId,
  billing,
  disconnected,
  onBillingUpdated,
  renderSectionError,
}: {
  targetId: string;
  projectId: string;
  billing: CloudTargetBilling;
  disconnected: boolean;
  onBillingUpdated: (billing: CloudTargetBilling) => void;
  renderSectionError: (sectionKey: string, sectionError: BillingApiError, fallbackMessage: string) => ReactNode;
}) {
  const consoleHref = useConsoleHref();
  const { notify } = useWorkspace();
  const [editor, setEditor] = useState<{ mode: 'create' } | { mode: 'edit'; budget: BillingBudget } | null>(null);
  const [deleting, setDeleting] = useState<BillingBudget | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const newBudgetBtnRef = useRef<HTMLButtonElement | null>(null);
  const returnFocusToRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    setEditor(null);
    setDeleting(null);
    setNotice(null);
  }, [targetId]);

  const budgets = billing.budgets;
  const createReason = createBudgetGateReason(billing, disconnected);
  const editingBudget = editor?.mode === 'edit' ? editor.budget : null;
  const dialogCurrency = resolveBudgetCurrency(billing, editingBudget);

  function finalFocus(): HTMLElement | null {
    const opener = returnFocusToRef.current;
    if (opener?.isConnected) return opener;
    return newBudgetBtnRef.current;
  }

  function handleSaved(result: BudgetMutationResponse, mode: 'create' | 'edit') {
    onBillingUpdated(result.billing);
    const label = result.budget?.displayName;
    const message = mode === 'create'
      ? (label ? `Created budget alert "${label}".` : 'Created budget alert.')
      : (label ? `Updated budget alert "${label}".` : 'Updated budget alert.');
    setNotice(message);
    notify?.({ tone: 'success', title: message });
  }

  function handleDeleted(result: BudgetMutationResponse, displayName: string) {
    onBillingUpdated(result.billing);
    const message = `Deleted budget alert "${displayName}".`;
    setNotice(message);
    notify?.({ tone: 'success', title: message });
  }

  return (
    <>
      <Panel id="configured-budgets" className="grid gap-3 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold text-foreground">Configured budgets</h3>
            {budgets.stale && (
              <StatusPill tone="warning" title="Soldeck could not refresh this. It shows the last answer it got.">
                May be out of date
              </StatusPill>
            )}
            {budgets.observedAt && (
              <span className="text-[11px] text-muted-foreground">
                Observed by Soldeck <RelativeTime value={budgets.observedAt} />
              </span>
            )}
          </div>
          <GatedButton
            ref={newBudgetBtnRef}
            type="button"
            size="sm"
            variant="outline"
            reason={createReason}
            onClick={event => {
              returnFocusToRef.current = event.currentTarget;
              setNotice(null);
              setEditor({ mode: 'create' });
            }}
          >
            <Plus className="size-3.5" aria-hidden="true" />
            New budget alert
          </GatedButton>
        </div>

        {notice && <InlineAlert tone="success">{notice}</InlineAlert>}

        {budgets.error && renderSectionError(
          'budgets',
          budgets.error,
          'Could not list Cloud Billing Budgets.',
        )}

        {budgets.data && budgets.data.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            No budget alerts apply to this project yet. Use{' '}
            <span className="font-medium text-foreground">New budget alert</span>{' '}
            above so Google emails you when monthly spending reaches your chosen levels.
          </p>
        ) : budgets.data && budgets.data.length > 0 ? (
          <ul className="grid gap-2.5">
            {budgets.data.map(budget => {
              const tags = budgetFilterTags(budget);
              const editReason = editBudgetGateReason(budget, billing, disconnected);
              const deleteReason = deleteBudgetGateReason(budget, billing, disconnected);
              return (
                <li key={budget.name} className="grid gap-1.5 rounded-lg border border-border bg-muted/20 p-3 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-foreground">{budget.displayName}</span>
                      <StatusPill tone="neutral">{budgetScopeLabel(budget.scope)}</StatusPill>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <a
                        href={consoleHref(budget.consoleUrl)}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 px-1 text-[11px] font-medium text-muted-foreground hover:text-foreground"
                      >
                        Budgets Console
                        <ArrowUpRight className="size-3" aria-hidden="true" />
                      </a>
                      <GatedButton
                        type="button"
                        size="xs"
                        variant="outline"
                        aria-label={`Edit ${budget.displayName}`}
                        reason={editReason}
                        onClick={event => {
                          returnFocusToRef.current = event.currentTarget;
                          setNotice(null);
                          setEditor({ mode: 'edit', budget });
                        }}
                      >
                        Edit
                      </GatedButton>
                      <GatedButton
                        type="button"
                        size="xs"
                        variant="ghost"
                        aria-label={`Delete ${budget.displayName}`}
                        reason={deleteReason}
                        onClick={event => {
                          returnFocusToRef.current = event.currentTarget;
                          setNotice(null);
                          setDeleting(budget);
                        }}
                      >
                        Delete
                      </GatedButton>
                    </div>
                  </div>
                  <p className="text-muted-foreground">
                    Amount:{' '}
                    <strong className="font-mono text-foreground">
                      {budget.amount.type === 'specified'
                        ? formatDecimalMoney(budget.amount.money.amount, budget.amount.money.currency)
                        : 'Last period spend'}
                    </strong>
                    {' · '}
                    {budgetPeriodLabel(budget.period)}
                  </p>
                  {budget.thresholds.length > 0 && (
                    <p className="text-muted-foreground">
                      Alert thresholds:{' '}
                      {budget.thresholds.map(t => `${Math.round(t.thresholdPercent * 100)}% (${t.spendBasis.toLowerCase().replaceAll('_', ' ')})`).join(', ')}
                    </p>
                  )}
                  {budget.emailProjectOwners && (
                    <p className="text-muted-foreground">Also emails project owners</p>
                  )}
                  {tags.length > 0 && (
                    <p className="text-[11px] text-muted-foreground">Filters: {tags.join(' · ')}</p>
                  )}
                </li>
              );
            })}
            <li className="list-none"><GoogleAccountNote className="text-[11px] text-muted-foreground" /></li>
          </ul>
        ) : null}
      </Panel>

      <BudgetAlertDialog
        open={editor !== null}
        onOpenChange={open => { if (!open) setEditor(null); }}
        targetId={targetId}
        projectId={projectId}
        budget={editingBudget}
        currency={dialogCurrency}
        finalFocus={finalFocus}
        onSaved={handleSaved}
      />

      <DeleteBudgetAlertDialog
        budget={deleting}
        onClose={() => setDeleting(null)}
        targetId={targetId}
        finalFocus={finalFocus}
        onDeleted={handleDeleted}
      />
    </>
  );
}
